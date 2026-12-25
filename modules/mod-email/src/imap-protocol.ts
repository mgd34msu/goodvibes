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
 * Reconstruct RFC 3501 `LIST` response lines from literal-safe IMAP chunks,
 * inlining `{N}\r\n<literal>` mailbox names as IMAP quoted strings so `parseListedMailboxes`
 * resolves literal mailbox names cleanly.
 */
export function inlineImapListChunks(
  chunks: readonly { readonly line: string; readonly literal?: string | undefined }[],
): string[] {
  const lines: string[] = [];
  for (const chunk of chunks) {
    if (chunk.literal !== undefined && /\{\d+\+?\}$/.test(chunk.line)) {
      const safeLit = quoteImapString(chunk.literal.replace(/[\r\n\0]+/g, ' '), 'mailbox');
      lines.push(chunk.line.replace(/\{\d+\+?\}$/, () => safeLit));
    } else {
      lines.push(chunk.line);
    }
  }
  return lines;
}

/**
 * The mailboxes in RFC 6154 `LIST` responses (`* LIST (\HasNoChildren \Drafts) "/" "[Gmail]/Drafts"`) that hold mails,
 * with their attributes in small letters; supports quoted/atom and RFC 3501 literal mailbox names.
 */
export function parseListedMailboxes(listLines: readonly string[]): Array<{ readonly mailbox: string; readonly attrs: readonly string[] }> {
  const listed: Array<{ readonly mailbox: string; readonly attrs: readonly string[] }> = [];
  for (let i = 0; i < listLines.length; i += 1) {
    const line = listLines[i]!;
    const m = /^\*\s+LIST\s+\(([^)]*)\)\s+(?:"(?:\\.|[^"\\])*"|NIL)\s+(.+)$/i.exec(line.trim());
    if (!m) continue;
    const attrs = m[1]!.toLowerCase().split(/\s+/).filter(Boolean);
    let rawName = m[2]!.trim();
    let isLiteral = false;
    if (/^\{\d+\+?\}$/.test(rawName) && i + 1 < listLines.length) {
      rawName = listLines[i + 1]!;
      i += 1;
      isLiteral = true;
    }
    if (attrs.includes('\\noselect') || attrs.includes('\\nonexistent')) continue;
    const mailbox = !isLiteral && rawName.startsWith('"') && rawName.endsWith('"')
      ? rawName.slice(1, -1).replace(/\\(["\\])/g, '$1')
      : rawName;
    if (!mailbox || /^\{\d+\+?\}$/.test(mailbox)) continue;
    listed.push({ mailbox, attrs });
  }
  return listed;
}

export function parseSpecialUseMailboxes(listLines: readonly string[]): SpecialUseMailboxes {
  const listed = parseListedMailboxes(listLines);
  const first = (attr: string): string | undefined => listed.find(({ attrs }) => attrs.includes(attr))?.mailbox;
  const drafts = first('\\drafts');
  const archive = first('\\archive');
  const trash = first('\\trash');
  const sent = first('\\sent');
  const junk = first('\\junk');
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

/**
 * If `buf[pos]` begins an RFC 3501 / RFC 7888 IMAP literal (`{N}\r\n`, `{N}\n`, `{N+}\r\n`, `{N+}\n`),
 * return the byte offset immediately after the N literal bytes (or -1 if truncated beyond `buf.length`).
 * Returns `null` if `buf[pos]` is not a literal header.
 */
function skipImapLiteralBytes(buf: Buffer, pos: number): number | null {
  if (buf[pos] !== 0x7b) return null; // '{'
  const close = buf.indexOf(0x7d, pos + 1); // '}'
  if (close === -1) return null;
  const endDigits = close > pos + 1 && buf[close - 1] === 0x2b ? close - 1 : close; // optional '+'
  if (endDigits <= pos + 1) return null;
  for (let k = pos + 1; k < endDigits; k += 1) {
    const b = buf[k]!;
    if (b < 0x30 || b > 0x39) return null;
  }
  const size = Number.parseInt(buf.subarray(pos + 1, endDigits).toString('ascii'), 10);
  if (!Number.isSafeInteger(size) || size < 0) return null;
  let litStart = close + 1;
  if (litStart + 1 < buf.length && buf[litStart] === 0x0d && buf[litStart + 1] === 0x0a) {
    litStart += 2;
  } else if (litStart < buf.length && buf[litStart] === 0x0a) {
    litStart += 1;
  } else {
    return null;
  }
  const litEnd = litStart + size;
  return litEnd <= buf.length ? litEnd : -1;
}

/**
 * If `buf[pos]` is a literal size placeholder `{N}` or `{N+}` without inline literal payload bytes
 * (as produced when BODY[...] literals are stored separately from the FETCH metadata buffer),
 * return the byte offset immediately after `}`.
 */
function skipImapLiteralPlaceholder(buf: Buffer, pos: number): number | null {
  if (buf[pos] !== 0x7b) return null; // '{'
  const close = buf.indexOf(0x7d, pos + 1); // '}'
  if (close === -1) return null;
  const endDigits = close > pos + 1 && buf[close - 1] === 0x2b ? close - 1 : close;
  if (endDigits <= pos + 1) return null;
  for (let k = pos + 1; k < endDigits; k += 1) {
    const b = buf[k]!;
    if (b < 0x30 || b > 0x39) return null;
  }
  return close + 1;
}

function isImapWs(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
}

function skipImapQuotedString(buf: Buffer, pos: number): number {
  let i = pos + 1; // skip opening '"'
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x5c && i + 1 < buf.length) { // '\\'
      i += 2;
      continue;
    }
    if (b === 0x22) { // '"'
      return i + 1;
    }
    i += 1;
  }
  return buf.length;
}

function skipImapParenList(buf: Buffer, pos: number): number {
  let depth = 0;
  let inQuote = false;
  for (let i = pos; i < buf.length; i += 1) {
    const b = buf[i]!;
    if (inQuote) {
      if (b === 0x5c && i + 1 < buf.length) { i += 1; continue; }
      if (b === 0x22) inQuote = false;
      continue;
    }
    if (b === 0x22) { inQuote = true; continue; }
    if (b === 0x7b) {
      const litEnd = skipImapLiteralBytes(buf, i);
      if (litEnd === -1) return -1;
      if (litEnd !== null) {
        i = litEnd - 1;
        continue;
      }
      const placeholderEnd = skipImapLiteralPlaceholder(buf, i);
      if (placeholderEnd !== null) {
        i = placeholderEnd - 1;
        continue;
      }
    }
    if (b === 0x28) {
      depth += 1;
    } else if (b === 0x29) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

interface ParsedTopLevelFetchItems {
  readonly uid?: number | undefined;
  readonly flags: readonly string[];
  readonly bodyStructure?: string | undefined;
  /** When the server took the message in (`INTERNALDATE`), in milliseconds. */
  readonly internalDate?: number | undefined;
}

/**
 * Quote-, literal-, and paren-depth-aware top-level RFC 3501 FETCH item scanner.
 * Only reads `UID`, `FLAGS`, `INTERNALDATE` and `BODYSTRUCTURE` at depth 1 of the FETCH attribute list,
 * preventing spoofed tokens inside quoted strings, IMAP literals, or nested `BODYSTRUCTURE` sublists.
 */
export function parseImapFetchItems(fetchLine: string): ParsedTopLevelFetchItems {
  const buf = Buffer.from(fetchLine, 'utf8');
  let pos = 0;
  while (pos < buf.length && isImapWs(buf[pos]!)) pos += 1;

  // Strip optional `* <seq> FETCH (` prefix or leading `(`
  let expectClosingParen = false;
  const prefixSlice = buf.subarray(pos, Math.min(buf.length, pos + 64)).toString('ascii');
  const fetchPrefix = /^\*\s+\d+\s+FETCH\s*\(/i.exec(prefixSlice);
  if (fetchPrefix) {
    pos += fetchPrefix[0].length;
    expectClosingParen = true;
  } else if (pos < buf.length && buf[pos] === 0x28) {
    pos += 1;
    expectClosingParen = true;
  }

  let uid: number | undefined;
  let flags: string[] | undefined;
  let bodyStructure: string | undefined;
  let internalDate: number | undefined;

  while (pos < buf.length) {
    while (pos < buf.length && isImapWs(buf[pos]!)) pos += 1;
    if (pos >= buf.length) break;
    if (buf[pos] === 0x29) {
      if (expectClosingParen) break;
      pos += 1;
      continue;
    }

    // Read top-level FETCH item key (including optional `[section]<offset>` for BODY[...])
    const keyStart = pos;
    let inBracket = false;
    let inQuote = false;
    while (pos < buf.length) {
      const b = buf[pos]!;
      if (inBracket) {
        if (inQuote) {
          if (b === 0x5c && pos + 1 < buf.length) { pos += 2; continue; }
          if (b === 0x22) inQuote = false;
          pos += 1;
          continue;
        }
        if (b === 0x22) { inQuote = true; pos += 1; continue; }
        if (b === 0x5d) { // ']'
          inBracket = false;
          pos += 1;
          // Consume optional `<origin>` suffix on BODY[...]<0>
          if (pos < buf.length && buf[pos] === 0x3c) { // '<'
            const gt = buf.indexOf(0x3e, pos + 1);
            if (gt !== -1) pos = gt + 1;
          }
          break;
        }
        pos += 1;
        continue;
      }
      if (b === 0x5b) { // '['
        inBracket = true;
        pos += 1;
        continue;
      }
      if (isImapWs(b) || b === 0x28 || b === 0x29) break;
      pos += 1;
    }
    if (pos === keyStart) {
      // Unexpected token at top level; advance past it safely so we never loop infinitely
      if (buf[pos] === 0x28) {
        const listEnd = skipImapParenList(buf, pos);
        if (listEnd === -1) break;
        pos = listEnd;
      } else if (buf[pos] === 0x22) {
        pos = skipImapQuotedString(buf, pos);
      } else {
        pos += 1;
      }
      continue;
    }
    const keyUpper = buf.subarray(keyStart, pos).toString('ascii').toUpperCase();

    while (pos < buf.length && isImapWs(buf[pos]!)) pos += 1;
    if (pos >= buf.length) break;

    // Read top-level FETCH item value
    const valStart = pos;
    let valEnd = pos;
    const vb = buf[pos]!;
    if (vb === 0x28) { // '(' parenthesized list
      const end = skipImapParenList(buf, pos);
      if (end === -1) break; // truncated list
      valEnd = end;
      pos = end;
    } else if (vb === 0x22) { // '"' quoted string
      const end = skipImapQuotedString(buf, pos);
      valEnd = end;
      pos = end;
    } else if (vb === 0x7b) { // '{' literal or placeholder
      const litEnd = skipImapLiteralBytes(buf, pos);
      if (litEnd === -1) break;
      if (litEnd !== null) {
        valEnd = litEnd;
        pos = litEnd;
      } else {
        const placeholderEnd = skipImapLiteralPlaceholder(buf, pos);
        if (placeholderEnd !== null) {
          valEnd = placeholderEnd;
          pos = placeholderEnd;
        } else {
          while (pos < buf.length && !isImapWs(buf[pos]!) && buf[pos] !== 0x29) pos += 1;
          valEnd = pos;
        }
      }
    } else {
      while (pos < buf.length && !isImapWs(buf[pos]!) && buf[pos] !== 0x28 && buf[pos] !== 0x29) pos += 1;
      valEnd = pos;
    }

    if (keyUpper === 'UID' && uid === undefined) {
      const uidText = buf.subarray(valStart, valEnd).toString('ascii');
      if (/^\d+$/.test(uidText)) {
        const parsedUid = Number.parseInt(uidText, 10);
        if (Number.isSafeInteger(parsedUid) && parsedUid > 0) {
          uid = parsedUid;
        }
      }
    } else if (keyUpper === 'FLAGS' && flags === undefined) {
      if (buf[valStart] === 0x28 && valEnd > valStart + 1 && buf[valEnd - 1] === 0x29) {
        flags = buf.subarray(valStart + 1, valEnd - 1).toString('utf8').trim().split(/\s+/).filter(Boolean);
      }
    } else if (keyUpper === 'BODYSTRUCTURE' && bodyStructure === undefined) {
      if (buf[valStart] === 0x28 && valEnd > valStart + 1 && buf[valEnd - 1] === 0x29) {
        bodyStructure = buf.subarray(valStart, valEnd).toString('utf8');
      }
    } else if (keyUpper === 'INTERNALDATE' && internalDate === undefined) {
      const at = Date.parse(buf.subarray(valStart, valEnd).toString('ascii').replace(/^"|"$/g, '').trim());
      if (Number.isFinite(at) && at > 0) internalDate = at;
    }
  }

  return {
    ...(uid !== undefined ? { uid } : {}),
    flags: flags ?? [],
    ...(bodyStructure !== undefined ? { bodyStructure } : {}),
    ...(internalDate !== undefined ? { internalDate } : {}),
  };
}

export function parseImapFlags(fetchLine: string): string[] {
  return [...parseImapFetchItems(fetchLine).flags];
}

export function parseImapBodyStructure(fetchLine: string): string | undefined {
  return parseImapFetchItems(fetchLine).bodyStructure;
}

/**
 * Parse a `UID FETCH` response block extracting UID, FLAGS, and raw BODYSTRUCTURE slice
 * strictly from top-level FETCH item pairs (immune to quoted/literal/nested-BODYSTRUCTURE spoofing).
 */
export function parseImapUidFetchLine(line: string): ImapUidFetchMetadata | null {
  const parsed = parseImapFetchItems(line);
  if (parsed.uid === undefined) return null;
  return {
    uid: parsed.uid,
    flags: parsed.flags,
    ...(parsed.bodyStructure ? { bodyStructure: parsed.bodyStructure } : {}),
  };
}

/**
 * Build an RFC 3501 `APPEND` header line for saving an RFC 5322 draft to the server's `\Drafts` folder.
 */
export function buildImapAppendHeader(tag: string, mailbox: string, rawMessage: string, flags: readonly string[] = ['\\Draft', '\\Seen']): {
  readonly commandLine: string;
  readonly byteLength: number;
} {
  const safeTag = tag.trim();
  if (!safeTag || !/^[A-Za-z0-9._-]+$/.test(safeTag)) {
    throw new Error('Invalid IMAP APPEND command tag');
  }
  const safeFlags = flags.map((f) => {
    const trimmed = f.trim();
    if (!trimmed || /[\r\n\0\s()]/.test(trimmed)) {
      throw new Error(`Invalid IMAP APPEND flag: "${f}"`);
    }
    return trimmed;
  });
  const byteLength = Buffer.byteLength(rawMessage, 'utf8');
  const flagList = safeFlags.length > 0 ? ` (${safeFlags.join(' ')})` : '';
  return {
    commandLine: `${safeTag} APPEND ${quoteImapString(mailbox, 'mailbox')}${flagList} {${byteLength}}`,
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
