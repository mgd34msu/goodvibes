import { createHash } from 'node:crypto';
import { isLongNumber } from '@goodvibes/redaction';

/**
 * Extracts normalized outgoing fields (`Record<string, string>`) from tool call inputs
 * across network, exec, messaging, email, browser, forge, and MCP tools, for `findContentTaint()`
 * and for binding an owner approval to what it was given for.
 */

export interface OutgoingTaintSpec {
  readonly outgoingFields: Record<string, string>;
  readonly exactMatchFields: readonly string[];
  readonly stripQuotedFields: readonly string[];
}

const MAX_EXTRACTED_FIELDS = 32;
const MAX_FIELD_CHARS = 32_768;
const MAX_UNPACK_DEPTH = 3;

const RECIPIENT_FIELD_KEYS: ReadonlySet<string> = new Set([
  'to',
  'cc',
  'bcc',
  'recipient',
  'recipients',
  'replyto',
  'reply_to',
  'from',
  'channel',
  'channelid',
  'channel_id',
  'room',
  'roomid',
  'room_id',
  'chatid',
  'chat_id',
  'thread',
  'threadid',
  'thread_id',
  'user',
  'userid',
  'user_id',
  'target',
  'phone',
  'phonenumber',
  'phone_number',
  'email',
  'attendees',
]);

const URL_FIELD_KEYS: ReadonlySet<string> = new Set([
  'url',
  'urls',
  'uri',
  'endpoint',
  'webhook',
  'webhookurl',
  'webhook_url',
  'href',
  'baseurl',
  'base_url',
  'origin',
  'host',
  'hostname',
]);

const HEADER_FIELD_KEYS: ReadonlySet<string> = new Set([
  'headers',
  'header',
]);

const BODY_FIELD_KEYS: ReadonlySet<string> = new Set([
  'subject',
  'title',
  'body',
  'text',
  'html',
  'markdown',
  'content',
  'message',
  'msg',
  'payload',
  'data',
  'json',
  'form',
  'formdata',
  'form_data',
  'body_data',
  'body_base64',
  'query',
  'params',
  'prompt',
  'input',
  'value',
  'selector',
  'comment',
  'description',
  'summary',
  'notes',
  'note',
  'draft',
  'script',
  'code',
  'expression',
]);

const COMMAND_FIELD_KEYS: ReadonlySet<string> = new Set([
  'command',
  'cmd',
  'shell',
  'args',
  'argv',
]);

const PATH_FIELD_KEYS: ReadonlySet<string> = new Set([
  'path',
  'file',
  'filepath',
  'file_path',
  'targetpath',
  'target_path',
  'dest',
  'destination',
  'output',
  'outputpath',
  'output_path',
  'source',
  'src',
  'cwd',
  'workingdirectory',
  'working_directory',
  'files',
  'attachments',
  'attachment',
]);

const NESTED_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  'arguments',
  'request',
  'options',
  'fields',
  'action',
]);

const EXACT_MATCH_OUTGOING_KEYS: ReadonlySet<string> = new Set([
  'to',
  'cc',
  'bcc',
  'recipient',
  'recipients',
  'replyto',
  'reply_to',
  'channel',
  'channelid',
  'channel_id',
  'room',
  'roomid',
  'room_id',
  'chatid',
  'chat_id',
  'target',
  'phone',
  'phonenumber',
  'phone_number',
  'email',
  'attendees',
  'url',
  'urls',
  'uri',
  'endpoint',
  'webhook',
  'webhookurl',
  'webhook_url',
  'href',
  'baseurl',
  'base_url',
  'origin',
  'host',
  'hostname',
]);

const REPLY_BODY_KEYS: ReadonlySet<string> = new Set([
  'body',
  'text',
  'html',
  'markdown',
  'message',
  'content',
]);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isLongNumber(value);
}

function clampText(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_FIELD_CHARS) return trimmed;
  // Append exact length + SHA-256 digest of the full untruncated string so OwnerApproval
  // digests commit to the entire payload and truncated exact-match fields never appear bare.
  const digest = createHash('sha256').update(trimmed).digest('hex');
  return `${trimmed.slice(0, MAX_FIELD_CHARS)}\n[truncated:${trimmed.length}:${digest}]`;
}

function stringifyScalarOrJson(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null || value === undefined) return '';
  return safeJson(value);
}

function collectExtraRecordFields(
  record: Readonly<Record<string, unknown>>,
  consumedKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  let extras: Record<string, unknown> | undefined;
  for (const [k, v] of Object.entries(record)) {
    if (consumedKeys.has(k) || v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim().length === 0) continue;
    if (!extras) extras = Object.create(null) as Record<string, unknown>;
    extras[k] = v;
  }
  return extras;
}

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    return typeof serialized === 'string' ? clampText(serialized) : '[unserializable_field]';
  } catch {
    return '[unserializable_field]';
  }
}

function formatRecipientValue(value: unknown): string {
  if (typeof value === 'string') return clampText(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const formatted = formatRecipientValue(item);
      if (formatted) parts.push(formatted);
    }
    return clampText(parts.join(', '));
  }
  if (isPlainRecord(value)) {
    const addrKeys = ['email', 'address', 'handle', 'phone', 'id', 'target'] as const;
    const nameKeys = ['name', 'displayName'] as const;
    const addrKey = addrKeys.find((k) => typeof value[k] === 'string' && (value[k] as string).trim().length > 0);
    const nameKey = nameKeys.find((k) => typeof value[k] === 'string' && (value[k] as string).trim().length > 0);
    if (addrKey) {
      const cleanAddr = (value[addrKey] as string).trim();
      const consumed = new Set<string>([addrKey]);
      let base = cleanAddr;
      if (nameKey) {
        const cleanName = (value[nameKey] as string).trim();
        consumed.add(nameKey);
        if (cleanName && cleanName !== cleanAddr) {
          base = `${cleanName} <${cleanAddr}>`;
        }
      }
      const extras = collectExtraRecordFields(value, consumed);
      if (extras) {
        const extraJson = safeJson(extras);
        if (extraJson) return clampText(`${base}, ${extraJson}`);
      }
      return clampText(base);
    }
    return safeJson(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

function formatUrlRecord(record: Readonly<Record<string, unknown>>): string {
  const urlKeys = ['url', 'uri', 'href'] as const;
  const urlKey = urlKeys.find((k) => typeof record[k] === 'string' && (record[k] as string).trim().length > 0);
  if (urlKey) {
    const cleanUrl = (record[urlKey] as string).trim();
    const extras = collectExtraRecordFields(record, new Set([urlKey]));
    if (extras) {
      const extraJson = safeJson(extras);
      if (extraJson) return `${cleanUrl}\n${extraJson}`;
    }
    return cleanUrl;
  }
  return safeJson(record);
}

function formatUrlValue(value: unknown): string {
  if (typeof value === 'string') return clampText(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        parts.push(item.trim());
      } else if (isPlainRecord(item)) {
        const formatted = formatUrlRecord(item);
        if (formatted) parts.push(formatted);
      } else if (item !== null && item !== undefined) {
        const encoded = stringifyScalarOrJson(item);
        if (encoded) parts.push(encoded);
      }
    }
    return clampText(parts.join('\n'));
  }
  if (isPlainRecord(value)) {
    return clampText(formatUrlRecord(value));
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

function formatHeadersValue(value: unknown): string {
  if (typeof value === 'string') return clampText(value);
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        lines.push(item.trim());
      } else if (Array.isArray(item)) {
        if (item.length === 2) {
          lines.push(`${stringifyScalarOrJson(item[0])}: ${stringifyScalarOrJson(item[1])}`);
        } else {
          const encoded = safeJson(item);
          if (encoded) lines.push(encoded);
        }
      } else if (isPlainRecord(item)) {
        const nameKey =
          typeof item['name'] === 'string'
            ? 'name'
            : typeof item['key'] === 'string'
              ? 'key'
              : typeof item['header'] === 'string'
                ? 'header'
                : undefined;
        const valKey =
          item['value'] !== undefined
            ? 'value'
            : item['val'] !== undefined
              ? 'val'
              : undefined;
        if (nameKey) {
          const consumed = new Set<string>([nameKey, ...(valKey ? [valKey] : [])]);
          const extras = collectExtraRecordFields(item, consumed);
          if (!extras) {
            lines.push(`${item[nameKey]}: ${valKey ? stringifyScalarOrJson(item[valKey]) : ''}`);
          } else {
            const encoded = safeJson(item);
            if (encoded) lines.push(encoded);
          }
        } else {
          const encoded = safeJson(item);
          if (encoded) lines.push(encoded);
        }
      } else if (item !== null && item !== undefined) {
        const encoded = stringifyScalarOrJson(item);
        if (encoded) lines.push(encoded);
      }
    }
    return clampText(lines.join('\n'));
  }
  if (isPlainRecord(value)) {
    const lines: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
        lines.push(`${k}: ${String(v)}`);
      } else {
        const encoded = safeJson(v);
        if (encoded) lines.push(`${k}: ${encoded}`);
      }
    }
    return clampText(lines.join('\n'));
  }
  return '';
}

function formatCommandValue(value: unknown): string {
  if (typeof value === 'string') return clampText(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((item) =>
        typeof item === 'string'
          ? item.trim()
          : typeof item === 'number' || typeof item === 'boolean' || typeof item === 'bigint'
            ? String(item)
            : safeJson(item),
      )
      .filter((s) => s.length > 0);
    return clampText(parts.join(' '));
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return safeJson(value);
}

function formatPathOrAttachmentValue(value: unknown): string {
  if (typeof value === 'string') return clampText(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        parts.push(item.trim());
      } else if (isPlainRecord(item)) {
        const pathKeys = ['path', 'filePath', 'filename', 'name'] as const;
        const contentKeys = ['content', 'text', 'body', 'data', 'base64', 'bytes', 'payload'] as const;
        const pathKey = pathKeys.find((k) => typeof item[k] === 'string' && (item[k] as string).trim().length > 0);
        const contentKey = contentKeys.find((k) => typeof item[k] === 'string' && (item[k] as string).trim().length > 0);
        const consumed = new Set<string>();
        const pieces: string[] = [];
        if (pathKey) {
          consumed.add(pathKey);
          pieces.push((item[pathKey] as string).trim());
        }
        if (contentKey) {
          consumed.add(contentKey);
          pieces.push((item[contentKey] as string).trim());
        }
        const extras = collectExtraRecordFields(item, consumed);
        if (pieces.length > 0) {
          if (extras) {
            const extraJson = safeJson(extras);
            if (extraJson) pieces.push(extraJson);
          }
          parts.push(pieces.join(': '));
        } else {
          const encoded = safeJson(item);
          if (encoded) parts.push(encoded);
        }
      } else if (item !== null && item !== undefined) {
        const encoded = stringifyScalarOrJson(item);
        if (encoded) parts.push(encoded);
      }
    }
    return clampText(parts.join('\n'));
  }
  if (isPlainRecord(value)) {
    return safeJson(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

function formatBodyValue(value: unknown): string {
  if (typeof value === 'string') return clampText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null || value === undefined) return '';
  return safeJson(value);
}

const OVERFLOW_FIELD_KEY = '__overflow__';

/**
 * Extract structured outbound fields (`to`, `cc`, `bcc`, `url`, `headers`, `subject`,
 * `body`, `command`, `args`, `path`, `attachments`, etc.) from a tool call's raw input
 * for per-field content-taint analysis (`findContentTaint`).
 */
export function extractOutgoingFieldsForTool(
  _toolName: string,
  input: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  const overflowParts: string[] = [];
  let fieldCount = 0;

  const isReservedKey = (key: string): boolean =>
    key === '__proto__' || key === 'constructor' || key === 'prototype';

  const appendOverflow = (key: string, value: string): void => {
    const cleaned = value.trim();
    if (!cleaned) return;
    overflowParts.push(key ? `${key}=${cleaned}` : cleaned);
  };

  const defineOwnField = (key: string, value: string): void => {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };

  const setField = (key: string, value: string): void => {
    if (!value) return;
    if (isReservedKey(key)) {
      appendOverflow(`reserved:${key}`, value);
      return;
    }
    const existing = Object.hasOwn(out, key) ? out[key] : undefined;
    if (existing === undefined) {
      if (fieldCount >= MAX_EXTRACTED_FIELDS) {
        appendOverflow(key, value);
        return;
      }
      defineOwnField(key, value);
      fieldCount += 1;
    } else if (existing !== value) {
      defineOwnField(key, clampText(`${existing}\n${value}`));
    }
  };

  const inspectRecord = (record: Readonly<Record<string, unknown>>, depth: number, prefix: string): void => {
    if (depth > MAX_UNPACK_DEPTH || fieldCount >= MAX_EXTRACTED_FIELDS) {
      const encoded = safeJson(record);
      if (encoded && encoded !== '{}') {
        appendOverflow(prefix || '__deep__', encoded);
      } else if (Object.keys(record).length > 0) {
        appendOverflow(prefix || '__deep__', '[unserializable_overflow]');
      }
      return;
    }

    const unknownScalarEntries: Array<readonly [string, string]> = [];

    for (const [rawKey, value] of Object.entries(record)) {
      if (value === undefined || value === null) continue;
      const fieldKey = prefix ? `${prefix}.${rawKey}` : rawKey;
      if (isReservedKey(rawKey)) {
        const formatted = typeof value === 'string' ? clampText(value) : stringifyScalarOrJson(value);
        if (formatted) {
          appendOverflow(`reserved:${fieldKey}`, formatted);
        }
        continue;
      }
      const lowerKey = rawKey.toLowerCase();

      if (RECIPIENT_FIELD_KEYS.has(lowerKey)) {
        setField(rawKey, formatRecipientValue(value));
        continue;
      }
      if (URL_FIELD_KEYS.has(lowerKey)) {
        setField(rawKey, formatUrlValue(value));
        continue;
      }
      if (HEADER_FIELD_KEYS.has(lowerKey)) {
        setField(rawKey, formatHeadersValue(value));
        continue;
      }
      if (COMMAND_FIELD_KEYS.has(lowerKey)) {
        setField(rawKey, formatCommandValue(value));
        continue;
      }
      if (PATH_FIELD_KEYS.has(lowerKey)) {
        setField(rawKey, formatPathOrAttachmentValue(value));
        continue;
      }
      if (BODY_FIELD_KEYS.has(lowerKey)) {
        // Also unpack nested structured body objects for recipient/url subfields (e.g. `message: { to, text }`)
        if (isPlainRecord(value) && (lowerKey === 'message' || lowerKey === 'payload' || lowerKey === 'data')) {
          inspectRecord(value, depth + 1, '');
        }
        setField(rawKey, formatBodyValue(value));
        continue;
      }
      if (NESTED_WRAPPER_KEYS.has(lowerKey) && isPlainRecord(value)) {
        inspectRecord(value, depth + 1, '');
        continue;
      }

      if (typeof value === 'string') {
        const cleaned = clampText(value);
        if (cleaned) unknownScalarEntries.push([fieldKey, cleaned]);
      } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        unknownScalarEntries.push([fieldKey, String(value)]);
      } else if (Array.isArray(value)) {
        // Extract URLs/emails/bodies nested inside request lists (e.g. `urls: [{ url, body }]` or `actions: [...]`)
        const encoded = safeJson(value);
        if (encoded && encoded !== '[]') {
          unknownScalarEntries.push([fieldKey, encoded]);
        }
      } else if (isPlainRecord(value)) {
        inspectRecord(value, depth + 1, fieldKey);
      }
    }

    // Preserve ALL sibling unknown string/array fields across every tool category
    // so non-standard parameter names (e.g. domain/service/cron/workflowId) cannot bypass per-field taint scanning.
    for (const [k, v] of unknownScalarEntries) {
      setField(k, v);
    }
  };

  inspectRecord(input, 0, '');

  if (overflowParts.length > 0) {
    const combinedOverflow = clampText(overflowParts.join('\n'));
    const existingOverflow = Object.hasOwn(out, OVERFLOW_FIELD_KEY) ? out[OVERFLOW_FIELD_KEY] : undefined;
    defineOwnField(
      OVERFLOW_FIELD_KEY,
      existingOverflow
        ? clampText(`${existingOverflow}\n${combinedOverflow}`)
        : combinedOverflow,
    );
  }

  return out;
}

/**
 * Return the subset of extracted outgoing field names that represent discrete recipients,
 * channels, or URLs/endpoints and should be checked first with `exactMatchFields`.
 */
export function exactMatchFieldsForOutgoing(
  fields: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const exact: string[] = [];
  for (const [key, val] of Object.entries(fields)) {
    if (typeof val !== 'string' || !val.trim()) continue;
    if (EXACT_MATCH_OUTGOING_KEYS.has(key) || EXACT_MATCH_OUTGOING_KEYS.has(key.toLowerCase())) {
      exact.push(key);
    }
  }
  return exact;
}

/**
 * Return body fields whose quoted parent message lines should be stripped on reply tools.
 */
export function stripQuotedFieldsForTool(
  toolName: string,
  fields: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  if (!/(?:reply|respond)/i.test(toolName)) return [];
  const strip: string[] = [];
  for (const [key, val] of Object.entries(fields)) {
    if (typeof val !== 'string' || !val.trim()) continue;
    if (REPLY_BODY_KEYS.has(key.toLowerCase())) {
      strip.push(key);
    }
  }
  return strip;
}

/**
 * Convenience helper returning `outgoingFields`, `exactMatchFields`, and `stripQuotedFields`
 * together for direct spreading into `PolicyRequest` or `findContentTaint`.
 */
export function extractOutgoingTaintSpecForTool(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): OutgoingTaintSpec {
  const outgoingFields = extractOutgoingFieldsForTool(toolName, input);
  return {
    outgoingFields,
    exactMatchFields: exactMatchFieldsForOutgoing(outgoingFields),
    stripQuotedFields: stripQuotedFieldsForTool(toolName, outgoingFields),
  };
}
