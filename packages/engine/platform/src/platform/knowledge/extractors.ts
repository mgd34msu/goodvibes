import { isClassicOperation, withConfiguredDecisionModelPolicy } from '../runtime/decision-policy.js';
import { createKnowledgeExtractionOwner, type KnowledgeExtractionOwner } from './extraction-ownership.js';
import { extname } from 'node:path';
import type { ArtifactDescriptor, ArtifactRecord } from '../artifacts/types.js';
import { guessMimeType } from '../artifacts/types.js';
import { describeHtmlReadabilityAvailability, extractReadableHtml, extractLightweightReadableHtml, type ReadableHtmlExtraction } from './html-readability.js';
import { extractPdf } from './pdf-extractor.js';
import { assertJudgmentInput, JudgmentInputError } from '../gate/judgment-input.js';
import { KNOWLEDGE_EXTRACTOR_VERSION, KNOWLEDGE_MAX_STRUCTURE_SEARCH_TEXT_CHARS, KnowledgeExtractionJudgmentHoldError, newKnowledgeExtractionIsReadable } from './extraction-policy.js';
import type { KnowledgeExtractionFormat } from './types.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { loadOptionalDependency } from '../utils/optional-dependency.js';
import { isRecord } from '../utils/record-coerce.js';

type JsZipModule = typeof import('jszip');
type JsZipArchive = Awaited<ReturnType<JsZipModule['loadAsync']>>;
type JsZipEntry = JsZipArchive['files'][string];

const MAX_OFFICE_ZIP_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_OFFICE_ZIP_ENTRIES = 256;
const MAX_OFFICE_ZIP_PARTS = 128;

interface OfficeZipBudget {
  remaining: number;
}

function assertOfficeZipEntryLimit(zip: JsZipArchive): void {
  if (Object.keys(zip.files).length > MAX_OFFICE_ZIP_ENTRIES) {
    throw new Error(`archive exceeds maximum entry count (${MAX_OFFICE_ZIP_ENTRIES})`);
  }
}

async function readBoundedZipEntryString(entry: JsZipEntry, budget: OfficeZipBudget): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let settled = false;
    const stream = entry.nodeStream('nodebuffer') as NodeJS.ReadableStream & { destroy?: () => void };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      stream.pause();
      stream.destroy?.();
      reject(error);
    };
    stream.on('data', (chunk: Uint8Array) => {
      if (settled) return;
      budget.remaining -= chunk.byteLength;
      if (budget.remaining < 0) {
        fail(new Error(`archive decompressed content exceeds ${MAX_OFFICE_ZIP_DECOMPRESSED_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    stream.resume();
  });
}

/**
 * `jszip` is an optionalDependency and the Office extractors are the only
 * things that need it. Reached at use rather than at module init, so an
 * installation without it still builds a daemon binary and still boots one,
 * see utils/optional-dependency.ts for what a static import of an optional
 * package does to both. `extractOfficeWithFallback` turns the unavailable case
 * into the plain-text fallback with the reason attached.
 */
async function loadJsZip(): Promise<JsZipModule> {
  const loaded = await loadOptionalDependency('jszip', () => import('jszip'));
  if (!loaded.available) throw new Error(loaded.reason);
  // jszip is CommonJS (`export = JSZip`). Reached through a dynamic import it
  // arrives as a namespace whose `default` holds that value; some runtimes also
  // hoist the value's own properties onto the namespace. Accept either.
  const namespace = loaded.module as JsZipModule & { readonly default?: JsZipModule };
  return namespace.default ?? namespace;
}

export interface KnowledgeExtractionResult {
  readonly extractorId: string;
  readonly format: KnowledgeExtractionFormat;
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly sections: readonly string[];
  readonly links: readonly string[];
  readonly estimatedTokens: number;
  readonly structure: Record<string, unknown>;
  readonly metadata: Record<string, unknown>;
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity);
}

function cleanText(value: string): string {
  return value
    .replace(/\u0000/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Linear O(N) replacement for `/<[^>]+>/g` (`allowEmpty=false`) and `/<[^>]*>/g` (`allowEmpty=true`). */
function stripAngleTags(value: string, allowEmpty: boolean): string {
  let cursor = 0;
  const parts: string[] = [];
  while (cursor < value.length) {
    const ltIdx = value.indexOf('<', cursor);
    if (ltIdx === -1) {
      parts.push(value.slice(cursor));
      break;
    }
    const gtIdx = value.indexOf('>', ltIdx + 1);
    if (gtIdx === -1) {
      parts.push(value.slice(cursor));
      break;
    }
    if (!allowEmpty && gtIdx === ltIdx + 1) {
      parts.push(value.slice(cursor, gtIdx + 1));
      cursor = gtIdx + 1;
      continue;
    }
    parts.push(value.slice(cursor, ltIdx), ' ');
    cursor = gtIdx + 1;
  }
  return parts.join('');
}

/**
 * The search text stored for a document: all of its text up to
 * `KNOWLEDGE_MAX_STRUCTURE_SEARCH_TEXT_CHARS`. A cut is recorded with the
 * total and retained character counts so search results can say they are partial.
 */
function searchTextStructure(value: string): { readonly searchText?: string; readonly searchTextTruncated?: true; readonly searchTextTotalChars?: number; readonly searchTextRetainedChars?: number } {
  const cleaned = cleanText(value);
  if (!cleaned) return {};
  if (cleaned.length <= KNOWLEDGE_MAX_STRUCTURE_SEARCH_TEXT_CHARS) return { searchText: cleaned };
  return { searchText: cleaned.slice(0, KNOWLEDGE_MAX_STRUCTURE_SEARCH_TEXT_CHARS), searchTextTruncated: true,
    searchTextTotalChars: cleaned.length, searchTextRetainedChars: KNOWLEDGE_MAX_STRUCTURE_SEARCH_TEXT_CHARS };
}

/** The limitation line for a cut search text, for `metadata.limitations`. */
function searchTextLimitations(structure: { readonly searchTextTruncated?: true; readonly searchTextTotalChars?: number; readonly searchTextRetainedChars?: number }): string[] {
  return structure.searchTextTruncated
    ? [`Search text keeps the first ${structure.searchTextRetainedChars} of ${structure.searchTextTotalChars} characters.`]
    : [];
}

/** Lines of a document in order, empty ones dropped; repeated lines are kept (they are content). */
function contentLines(values: Iterable<string>): string[] {
  const out: string[] = [];
  for (const value of values) { const cleaned = cleanText(value); if (cleaned) out.push(cleaned); }
  return out;
}

function estimateTokens(...chunks: Array<string | undefined | null>): number {
  const total = chunks
    .filter((value): value is string => typeof value === 'string')
    .reduce((sum, value) => sum + value.length, 0);
  return Math.max(1, Math.ceil(total / 4));
}

function firstNonEmptyLine(value: string): string | undefined {
  return value
    .split(/\n+/)
    .map((line) => line.trim())
    .find(Boolean);
}

function summarizeText(text: string, maxLength = 320): string | undefined {
  const cleaned = cleanText(text);
  if (!cleaned) return undefined;
  if (cleaned.length <= maxLength) return cleaned;
  const sentence = cleaned.match(/^(.{0,320}?[.!?])(?:\s|$)/)?.[1]?.trim();
  return sentence && sentence.length >= 40 ? sentence : `${cleaned.slice(0, maxLength - 1).trim()}…`;
}

function excerptText(text: string, maxLength = 480): string | undefined {
  const cleaned = cleanText(text);
  if (!cleaned) return undefined;
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1).trim()}…`;
}

function uniqueStrings(values: Iterable<string>, limit = 24): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = cleanText(value);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= limit) break;
  }
  return result;
}

function decodeBuffer(buffer: Buffer): string {
  return cleanText(decodeRaw(buffer));
}

/** The text as stored, for parsers of structured formats: nothing collapsed, trimmed or rewritten. */
function decodeRaw(buffer: Buffer): string {
  const text = buffer.toString('utf-8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function extractHtml(buffer: Buffer, owner: KnowledgeExtractionOwner): Promise<KnowledgeExtractionResult> {
  const html = buffer.toString('utf-8');
  let readable: ReadableHtmlExtraction | null;
  let readabilityWarning: string | undefined;
  let lightweight = false;
  try {
    readable = await extractReadableHtml(html, owner);
    if (!readable) {
      owner.assertCurrent();
      const availability = await describeHtmlReadabilityAvailability();
      owner.assertCurrent();
      if (!availability.available) {
        lightweight = true;
        readabilityWarning = `Used the lightweight HTML fallback: ${availability.reason ?? 'DOM parser unavailable'}`;
        readable = await extractLightweightReadableHtml(html, owner);
      }
    }
  } catch (error) {
    // A second parser can recover syntax failures. It cannot override a held reading.
    if (error instanceof KnowledgeExtractionJudgmentHoldError || error instanceof JudgmentInputError) throw error;
    lightweight = true;
    readabilityWarning = `DOM parsing failed; used lightweight HTML fallback: ${summarizeError(error)}`;
    logger.debug('Knowledge extraction: DOM parsing failed; using lightweight HTML parser', { error: summarizeError(error) });
    readable = await extractLightweightReadableHtml(html, owner);
  }
  const extractorId = lightweight ? 'html' : 'html-readability';
  const extractionPath = lightweight ? 'lightweight-html' : 'readability';
  const warnings = readabilityWarning ? { warnings: [readabilityWarning] } : {};
  if (!readable) {
    return {
      extractorId, format: 'html', summary: 'HTML extraction found no main content.',
      sections: [], links: [], estimatedTokens: 1, structure: { readableLength: 0 },
      metadata: { extractionPath, limitations: ['HTML extraction found no main content.'], ...warnings },
    };
  }
  const summary = summarizeText([readable.excerpt, readable.paragraphSamples[0], readable.textContent].filter(Boolean).join(' '));
  const excerpt = excerptText(readable.textContent);
  const unsure = readable.unsureBlockCount ?? 0;
  return {
    extractorId, format: 'html',
    ...(readable.title ? { title: readable.title } : {}),
    ...(summary ? { summary } : {}),
    ...(excerpt ? { excerpt } : {}),
    sections: readable.headings.length > 0 ? readable.headings.slice(0, 16) : uniqueStrings(readable.textContent.split(/\n+/), 8),
    links: readable.links,
    estimatedTokens: estimateTokens(readable.title, summary, readable.textContent),
    structure: { headings: readable.headings, readableLength: readable.length, paragraphSampleCount: readable.paragraphSamples.length, ...searchTextStructure(readable.textContent) },
    metadata: {
      paragraphSamples: readable.paragraphSamples.slice(0, 4),
      ...(readable.byline ? { byline: readable.byline } : {}),
      ...(readable.siteName ? { siteName: readable.siteName } : {}),
      ...(unsure > 0 ? { unsureBlockCount: unsure,
        limitations: [`${unsure} page block(s) could not be settled as main content or not; they were kept.`] } : {}),
      extractionPath, ...warnings,
    },
  };
}

function extractTextLike(
  buffer: Buffer,
  format: KnowledgeExtractionFormat,
  extractorId: string,
): KnowledgeExtractionResult {
  const text = decodeBuffer(buffer);
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const headings = lines.filter((line) => /^#{1,6}\s+/.test(line)).map((line) => line.replace(/^#{1,6}\s+/, ''));
  const sections = headings.length > 0 ? headings : uniqueStrings(lines.slice(0, 8), 8);
  const title = headings[0]! ?? firstNonEmptyLine(text);
  const summary = summarizeText(text);
  const links = uniqueStrings(
    Array.from(text.matchAll(/\bhttps?:\/\/[^\s)>"']+/g), (match) => match[0]),
    50,
  );
  const search = searchTextStructure(text);
  const limitations = searchTextLimitations(search);
  return {
    extractorId,
    format,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(excerptText(text) ? { excerpt: excerptText(text) } : {}),
    sections,
    links,
    estimatedTokens: estimateTokens(text),
    structure: {
      lineCount: lines.length,
      headingCount: headings.length,
      ...search,
    },
    metadata: limitations.length ? { limitations } : {},
  };
}

function extractJson(buffer: Buffer): KnowledgeExtractionResult {
  // Parsed from the raw text, so a string value keeps its spaces; only the search text is cleaned.
  const raw = decodeRaw(buffer);
  const text = cleanText(raw);
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rootKeys = isRecord(parsed)
      ? Object.keys(parsed).slice(0, 24)
      : [];
    const title = rootKeys.length > 0 ? `JSON object: ${rootKeys.slice(0, 3).join(', ')}` : 'JSON document';
    const summary = Array.isArray(parsed)
      ? `JSON array with ${parsed.length} item(s).`
      : `JSON object with ${rootKeys.length} top-level key(s).`;
    return {
      extractorId: 'json',
      format: 'json',
      title,
      summary,
      excerpt: excerptText(text),
      sections: rootKeys,
      links: uniqueStrings(Array.from(text.matchAll(/\bhttps?:\/\/[^\s",]+/g), (match) => match[0]), 50),
      estimatedTokens: estimateTokens(text),
      structure: {
        rootType: Array.isArray(parsed) ? 'array' : typeof parsed,
        rootKeys,
        itemCount: Array.isArray(parsed) ? parsed.length : undefined,
        ...searchTextStructure(text),
      },
      metadata: {},
    };
  } catch (error) {
    const parseWarning = `JSON parsing failed; used text fallback: ${summarizeError(error)}`;
    logger.debug('Knowledge extraction: JSON parse failed; using text fallback', {
      error: summarizeError(error),
    });
    const fallback = extractTextLike(buffer, 'json', 'json-fallback');
    return {
      ...fallback,
      metadata: {
        ...fallback.metadata,
        warnings: [parseWarning],
      },
    };
  }
}

/**
 * The header and the first five rows of a delimited table, parsed from the raw
 * text: a quoted cell keeps its delimiters, quotes and line breaks, and an
 * empty cell stays an empty cell. Nothing is cleaned before parsing.
 */
function parseDelimited(text: string, delimiter: ',' | '\t'): { headers: string[]; rows: string[][] } {
  const records: string[][] = [];
  let cells: string[] = [];
  let current = '';
  let inQuotes = false;
  let quoted = false;
  const endCell = (): void => { cells.push(quoted ? current : current.trim()); current = ''; quoted = false; };
  const endRecord = (): boolean => {
    endCell();
    // A blank line is not a row.
    if (!(cells.length === 1 && cells[0] === '')) records.push(cells);
    cells = [];
    return records.length >= 6;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') { current += '"'; index += 1; }
        else inQuotes = false;
      } else current += char;
      continue;
    }
    if (char === '"' && current.trim() === '') { current = ''; inQuotes = true; quoted = true; continue; }
    if (char === delimiter) { endCell(); continue; }
    if (char === '\r' && text[index + 1] === '\n') continue;
    if (char === '\n' || char === '\r') { if (endRecord()) break; continue; }
    current += char;
  }
  if (records.length < 6 && (current.length > 0 || cells.length > 0)) endRecord();
  if (records.length === 0) return { headers: [], rows: [] };
  return { headers: records[0]!, rows: records.slice(1, 6) };
}

function extractDelimited(buffer: Buffer, delimiter: ',' | '\t', format: 'csv' | 'tsv'): KnowledgeExtractionResult {
  // Parsed from the raw text (consecutive tabs are empty cells, a quoted cell may span lines); only the search text is cleaned.
  const raw = decodeRaw(buffer);
  const text = cleanText(raw);
  const { headers, rows } = parseDelimited(raw, delimiter);
  const summary = headers.length > 0
    ? `${format.toUpperCase()} table with ${headers.length} column(s); sampled ${rows.length} row(s).`
    : `${format.toUpperCase()} table.`;
  return {
    extractorId: format,
    format,
    title: headers.length > 0 ? `${format.toUpperCase()} sheet: ${headers.slice(0, 3).join(', ')}` : `${format.toUpperCase()} data`,
    summary,
    excerpt: excerptText(text),
    sections: headers,
    links: uniqueStrings(Array.from(text.matchAll(/\bhttps?:\/\/[^\s",]+/g), (match) => match[0]), 50),
    estimatedTokens: estimateTokens(text),
    structure: {
      headers,
      sampleRows: rows,
      rowCountSampled: rows.length,
      ...searchTextStructure(text),
    },
    metadata: {},
  };
}

function extractXml(buffer: Buffer): KnowledgeExtractionResult {
  const text = decodeBuffer(buffer);
  const tags = uniqueStrings(Array.from(text.matchAll(/<([a-zA-Z0-9:_-]+)(?:\s|>)/g), (match) => match[1] ?? ''), 20);
  const readable = cleanText(decodeHtmlEntities(stripAngleTags(text, false)));
  return {
    extractorId: 'xml',
    format: 'xml',
    title: tags[0] ? `XML: <${tags[0]}>` : 'XML document',
    summary: summarizeText(readable) ?? 'XML document.',
    excerpt: excerptText(readable),
    sections: tags,
    links: uniqueStrings(Array.from(text.matchAll(/\bhttps?:\/\/[^\s"'<]+/g), (match) => match[0]), 50),
    estimatedTokens: estimateTokens(readable),
    structure: { tags, ...searchTextStructure(readable) },
    metadata: {},
  };
}

function extractYaml(buffer: Buffer): KnowledgeExtractionResult {
  const text = decodeBuffer(buffer);
  const keys = uniqueStrings(
    Array.from(text.matchAll(/^([A-Za-z0-9_.-]+):/gm), (match) => match[1] ?? ''),
    24,
  );
  return {
    extractorId: 'yaml',
    format: 'yaml',
    title: keys[0]! ? `YAML: ${keys.slice(0, 3).join(', ')}` : 'YAML document',
    summary: summarizeText(text) ?? 'YAML document.',
    excerpt: excerptText(text),
    sections: keys.length > 0 ? keys : uniqueStrings(text.split(/\n+/), 8),
    links: uniqueStrings(Array.from(text.matchAll(/\bhttps?:\/\/[^\s"']+/g), (match) => match[0]), 50),
    estimatedTokens: estimateTokens(text),
    structure: { keys, ...searchTextStructure(text) },
    metadata: {},
  };
}

interface ScannedXmlElement {
  readonly full: string;
  readonly attrs: string;
  readonly body: string;
  readonly selfClosing: boolean;
}

function isXmlNameBoundary(ch: string | undefined): boolean {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function scanXmlStartTags(xml: string, tagName: string): string[] {
  const openToken = `<${tagName}`;
  const results: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const openIdx = xml.indexOf(openToken, cursor);
    if (openIdx === -1) break;
    const afterName = openIdx + openToken.length;
    if (!isXmlNameBoundary(xml[afterName])) {
      cursor = afterName;
      continue;
    }
    const gtIdx = xml.indexOf('>', afterName);
    if (gtIdx === -1) break;
    results.push(xml.slice(openIdx, gtIdx + 1));
    cursor = gtIdx + 1;
  }
  return results;
}

function scanXmlElements(
  xml: string,
  tagName: string,
  options: { readonly allowSelfClosing?: boolean } = {},
): ScannedXmlElement[] {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  const allowSelfClosing = options.allowSelfClosing === true;
  const results: ScannedXmlElement[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const openIdx = xml.indexOf(openToken, cursor);
    if (openIdx === -1) break;
    const afterName = openIdx + openToken.length;
    if (!isXmlNameBoundary(xml[afterName])) {
      cursor = afterName;
      continue;
    }
    const gtIdx = xml.indexOf('>', afterName);
    if (gtIdx === -1) break;
    const selfClosing = gtIdx > afterName && xml[gtIdx - 1] === '/';
    if (selfClosing) {
      if (allowSelfClosing) {
        results.push({
          full: xml.slice(openIdx, gtIdx + 1),
          attrs: xml.slice(afterName, gtIdx - 1),
          body: '',
          selfClosing: true,
        });
      }
      cursor = gtIdx + 1;
      continue;
    }
    const closeIdx = xml.indexOf(closeToken, gtIdx + 1);
    if (closeIdx === -1) break;
    const endIdx = closeIdx + closeToken.length;
    results.push({
      full: xml.slice(openIdx, endIdx),
      attrs: xml.slice(afterName, gtIdx),
      body: xml.slice(gtIdx + 1, closeIdx),
      selfClosing: false,
    });
    cursor = endIdx;
  }
  return results;
}

function stripXmlElements(xml: string, tagName: string): string {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let out = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const openIdx = xml.indexOf(openToken, cursor);
    if (openIdx === -1) {
      out += xml.slice(cursor);
      break;
    }
    const afterName = openIdx + openToken.length;
    if (!isXmlNameBoundary(xml[afterName])) {
      out += xml.slice(cursor, afterName);
      cursor = afterName;
      continue;
    }
    const gtIdx = xml.indexOf('>', afterName);
    if (gtIdx === -1) {
      out += xml.slice(cursor);
      break;
    }
    if (gtIdx > afterName && xml[gtIdx - 1] === '/') {
      out += xml.slice(cursor, openIdx);
      cursor = gtIdx + 1;
      continue;
    }
    const closeIdx = xml.indexOf(closeToken, gtIdx + 1);
    if (closeIdx === -1) {
      out += xml.slice(cursor);
      break;
    }
    out += xml.slice(cursor, openIdx);
    cursor = closeIdx + closeToken.length;
  }
  return out;
}

async function extractDocx(buffer: Buffer): Promise<KnowledgeExtractionResult> {
  const JSZip = await loadJsZip();
  const zip = await JSZip.loadAsync(buffer);
  assertOfficeZipEntryLimit(zip);
  const file = zip.file('word/document.xml');
  if (!file) throw new Error('the archive has no word/document.xml');
  const budget: OfficeZipBudget = { remaining: MAX_OFFICE_ZIP_DECOMPRESSED_BYTES };
  const xml = await readBoundedZipEntryString(file, budget);
  const paragraphXml = scanXmlElements(xml, 'w:p').map((el) => el.full);
  const paragraphText = (paragraph: string): string => scanXmlElements(paragraph, 'w:t')
    .map((part) => decodeHtmlEntities(part.body))
    .join('');
  const paragraphs = contentLines(paragraphXml.map(paragraphText));
  // Test each paragraph on its own: a pattern that starts at the first `<w:p`
  // and looks ahead for a heading style would swallow every paragraph before it.
  const headings = uniqueStrings(
    paragraphXml
      .filter((paragraph) => scanXmlStartTags(paragraph, 'w:pStyle').some((tag) => /w:val="Heading[0-9]+"/.test(tag)))
      .map(paragraphText),
    12,
  );
  const text = paragraphs.join('\n\n');
  const search = searchTextStructure(text);
  const limitations = searchTextLimitations(search);
  return {
    extractorId: 'docx',
    format: 'docx',
    title: headings[0] ?? paragraphs[0] ?? 'DOCX document',
    summary: summarizeText(text) ?? 'DOCX document.',
    excerpt: excerptText(text),
    sections: headings.length > 0 ? headings : paragraphs.slice(0, 8),
    links: uniqueStrings(Array.from(text.matchAll(/\bhttps?:\/\/[^\s)]+/g), (match) => match[0]), 50),
    estimatedTokens: estimateTokens(text),
    structure: {
      paragraphCount: paragraphs.length,
      headingCount: headings.length,
      ...search,
    },
    metadata: limitations.length ? { limitations } : {},
  };
}

/**
 * The text of one string item (a shared-string `<si>` or an inline `<is>`):
 * every `<t>` run joined in order, phonetic `<rPh>` runs left out, and a
 * self-closing `<t/>` read as empty.
 */
function stringItemText(itemXml: string): string {
  const withoutPhonetic = stripXmlElements(itemXml, 'rPh');
  return scanXmlElements(withoutPhonetic, 't', { allowSelfClosing: true })
    .map((el) => decodeHtmlEntities(el.body))
    .join('');
}

/** The shared-string table: exactly one entry per `<si>` item, so a cell's index finds its own text. */
function readSharedStrings(xml: string): string[] {
  return scanXmlElements(xml, 'si', { allowSelfClosing: true }).map((el) => stringItemText(el.body));
}

/** The attributes of one XML start tag, by their name as written (prefix included). */
function xmlAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(/(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes.set(match[1]!, decodeHtmlEntities(match[2] ?? match[3] ?? ''));
  }
  return attributes;
}

/** A relationship target resolved to its path in the archive (relative targets are relative to xl/). */
function workbookPartPath(target: string): string {
  const segments = target.startsWith('/') ? [] : ['xl'];
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/');
}

/**
 * The workbook's worksheets in tab order, each with its own name and the
 * archive path of its part, resolved through xl/_rels/workbook.xml.rels.
 * Chart and dialog sheets are left out. Without the rels part, the
 * xl/worksheets/sheetN.xml files are paired with the tab names in number order.
 */
async function xlsxWorksheets(
  zip: JsZipArchive,
  workbookXml: string,
  budget: OfficeZipBudget,
): Promise<Array<{ name: string; path: string }>> {
  const tabs = scanXmlStartTags(workbookXml, 'sheet').map((tag) => {
    const attributes = xmlAttributes(tag);
    const relationshipId = [...attributes].find(([key]) => /^[A-Za-z_][\w.-]*:id$/.test(key))?.[1];
    return { name: attributes.get('name') ?? '', relationshipId };
  });
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');
  const relsXml = relsFile ? await readBoundedZipEntryString(relsFile, budget) : undefined;
  if (relsXml === undefined) {
    const sheetNumber = (name: string) => Number(name.match(/sheet(\d+)\.xml$/i)?.[1] ?? 0);
    return Object.keys(zip.files)
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
      .sort((a, b) => sheetNumber(a) - sheetNumber(b))
      .map((path, index) => ({ name: tabs[index]?.name || path, path }));
  }
  const worksheetTargets = new Map<string, string>();
  for (const tag of scanXmlStartTags(relsXml, 'Relationship')) {
    const attributes = xmlAttributes(tag);
    const id = attributes.get('Id');
    const target = attributes.get('Target');
    if (id && target && /\/worksheet$/.test(attributes.get('Type') ?? '')) {
      worksheetTargets.set(id, workbookPartPath(target));
    }
  }
  return tabs.flatMap((tab) => {
    const path = tab.relationshipId === undefined ? undefined : worksheetTargets.get(tab.relationshipId);
    return path === undefined ? [] : [{ name: tab.name || path, path }];
  });
}

async function extractXlsx(buffer: Buffer): Promise<KnowledgeExtractionResult> {
  const JSZip = await loadJsZip();
  const zip = await JSZip.loadAsync(buffer);
  assertOfficeZipEntryLimit(zip);
  const budget: OfficeZipBudget = { remaining: MAX_OFFICE_ZIP_DECOMPRESSED_BYTES };
  const workbookFile = zip.file('xl/workbook.xml');
  const workbookXml = workbookFile ? await readBoundedZipEntryString(workbookFile, budget) : '';
  const sharedStringsFile = zip.file('xl/sharedStrings.xml');
  const sharedStringsXml = sharedStringsFile ? await readBoundedZipEntryString(sharedStringsFile, budget) : '';
  const sharedStrings = readSharedStrings(sharedStringsXml);
  // The capped, deduplicated tab list is for display only; each sheet's rows
  // are named by its own tab below.
  const sheetNames = uniqueStrings(
    scanXmlStartTags(workbookXml, 'sheet').map((tag) => xmlAttributes(tag).get('name') ?? ''),
    20,
  );
  const worksheets = await xlsxWorksheets(zip, workbookXml, budget);
  if (worksheets.length > MAX_OFFICE_ZIP_PARTS) {
    throw new Error(`workbook exceeds maximum worksheet count (${MAX_OFFICE_ZIP_PARTS})`);
  }
  const sheets: Array<{ name: string; rows: string[][] }> = [];
  for (const worksheet of worksheets) {
    const worksheetFile = zip.file(worksheet.path);
    const xml = worksheetFile ? await readBoundedZipEntryString(worksheetFile, budget) : undefined;
    if (!xml) continue;
    const rows = scanXmlElements(xml, 'row').map((rowEl) => {
      // Attributes are read from the tag itself: `t` is rarely the first one
      // (`<c r="A1" s="1" t="s">`), and a self-closing styled blank cell must
      // not swallow the next cell's value.
      return scanXmlElements(rowEl.body, 'c', { allowSelfClosing: true }).map((cellEl) => {
        const type = cellEl.attrs.match(/\bt="([^"]*)"/)?.[1] ?? '';
        const body = cellEl.body;
        const stored = scanXmlElements(body, 'v')[0]?.body;
        const inline = scanXmlElements(body, 'is')[0]?.body;
        const value = type === 'inlineStr' && inline !== undefined
          ? stringItemText(inline)
          : stored === undefined
            ? stringItemText(inline ?? '')
            : type === 's'
              ? (sharedStrings[Number(stored)] ?? stored)
              : decodeHtmlEntities(stored);
        return cleanText(value);
      }).filter(Boolean);
    }).filter((row) => row.length > 0);
    sheets.push({
      name: worksheet.name,
      rows,
    });
  }
  // Every row of every sheet is searchable; the structure keeps a small sample to show.
  const sampleSheets = sheets.slice(0, 3).map((sheet) => ({ name: sheet.name, rows: sheet.rows.slice(0, 6) }));
  const flatText = sheets.flatMap((sheet) => [sheet.name, ...sheet.rows.map((row) => row.join('\t'))]).join('\n');
  const search = searchTextStructure(flatText);
  const limitations = searchTextLimitations(search);
  return {
    extractorId: 'xlsx',
    format: 'xlsx',
    title: sheetNames[0] ? `Workbook: ${sheetNames[0]}` : 'XLSX workbook',
    summary: sheetNames.length > 0
      ? `Workbook with ${sheetNames.length} sheet(s): ${sheetNames.slice(0, 4).join(', ')}.`
      : 'XLSX workbook.',
    excerpt: excerptText(flatText),
    sections: sheetNames,
    links: uniqueStrings(Array.from(flatText.matchAll(/\bhttps?:\/\/[^\s)]+/g), (match) => match[0]), 50),
    estimatedTokens: estimateTokens(flatText),
    structure: {
      sheetNames,
      sheetCount: sheets.length,
      rowCount: sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0),
      sampleSheets,
      ...search,
    },
    metadata: limitations.length ? { limitations } : {},
  };
}

async function extractPptx(buffer: Buffer): Promise<KnowledgeExtractionResult> {
  const JSZip = await loadJsZip();
  const zip = await JSZip.loadAsync(buffer);
  assertOfficeZipEntryLimit(zip);
  const slideNumber = (name: string) => Number(name.match(/slide(\d+)\.xml$/i)?.[1] ?? 0);
  const slideEntries = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => slideNumber(a) - slideNumber(b));
  if (slideEntries.length > MAX_OFFICE_ZIP_PARTS) {
    throw new Error(`presentation exceeds maximum slide count (${MAX_OFFICE_ZIP_PARTS})`);
  }
  const budget: OfficeZipBudget = { remaining: MAX_OFFICE_ZIP_DECOMPRESSED_BYTES };
  const slides: Array<{ title: string; text: string }> = [];
  for (const path of slideEntries) {
    const slideFile = zip.file(path);
    const xml = slideFile ? await readBoundedZipEntryString(slideFile, budget) : undefined;
    if (!xml) continue;
    const text = contentLines(scanXmlElements(xml, 'a:t').map((el) => decodeHtmlEntities(el.body))).join('\n');
    if (!text) continue;
    slides.push({
      title: firstNonEmptyLine(text) ?? path,
      text,
    });
  }
  const combined = slides.map((slide) => `${slide.title}\n${slide.text}`).join('\n\n');
  const search = searchTextStructure(combined);
  const limitations = searchTextLimitations(search);
  return {
    extractorId: 'pptx',
    format: 'pptx',
    title: slides[0]?.title ?? 'PPTX deck',
    summary: slides.length > 0 ? `Slide deck with ${slides.length} extracted slide(s).` : 'PPTX deck.',
    excerpt: excerptText(combined),
    sections: slides.map((slide) => slide.title).slice(0, 12),
    links: uniqueStrings(Array.from(combined.matchAll(/\bhttps?:\/\/[^\s)]+/g), (match) => match[0]), 50),
    estimatedTokens: estimateTokens(combined),
    structure: {
      slideCount: slides.length,
      slides: slides.slice(0, 6),
      ...search,
    },
    metadata: limitations.length ? { limitations } : {},
  };
}

function chooseFormat(artifact: Pick<ArtifactDescriptor, 'mimeType' | 'filename'>): KnowledgeExtractionFormat {
  const mime = artifact.mimeType.toLowerCase();
  const filenameType = guessMimeType(artifact.filename);
  const effective = mime === 'application/octet-stream' ? filenameType : mime;
  if (effective === 'text/markdown') return 'markdown';
  if (effective === 'text/html') return 'html';
  if (effective === 'application/json') return 'json';
  if (effective === 'text/csv') return 'csv';
  if (effective === 'text/tab-separated-values') return 'tsv';
  if (effective === 'application/xml' || effective === 'text/xml') return 'xml';
  if (effective === 'application/yaml' || effective === 'text/yaml' || effective === 'text/x-yaml') return 'yaml';
  if (effective === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (effective === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (effective === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (effective === 'application/pdf') return 'pdf';
  if (effective.startsWith('text/')) return 'text';
  const ext = extname((artifact.filename ?? '').toLowerCase());
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.json') return 'json';
  if (ext === '.csv') return 'csv';
  if (ext === '.tsv') return 'tsv';
  if (ext === '.xml') return 'xml';
  if (ext === '.yaml' || ext === '.yml') return 'yaml';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.pptx') return 'pptx';
  if (ext === '.pdf') return 'pdf';
  return 'unknown';
}

/**
 * An Office file that cannot be read is not extracted, the same as an unreadable
 * PDF: decoding its compressed archive as text would index noise.
 */
async function extractOffice(
  buffer: Buffer,
  format: 'docx' | 'xlsx' | 'pptx',
  extractor: (input: Buffer) => Promise<KnowledgeExtractionResult>,
): Promise<KnowledgeExtractionResult> {
  try {
    return await extractor(buffer);
  } catch (error) {
    logger.debug('Knowledge extraction: office parse failed', { format, error: summarizeError(error) });
    throw new Error(`${format.toUpperCase()} extraction failed: the file could not be read as a ${format.toUpperCase()} document (${summarizeError(error)}). Re-save or re-export the file and ingest it again.`);
  }
}

/** Full original document admission for multimodal entity readings, before extractor sampling.
 * Office archives must be expanded locally: inspecting compressed bytes cannot screen late text.
 */
export async function readKnowledgeArtifactJudgmentSource(
  artifact: Pick<ArtifactRecord, 'id' | 'mimeType' | 'filename'>,
  buffer: Buffer,
): Promise<string> {
  const original = buffer.toString('utf-8');
  assertJudgmentInput(original);
  if (['docx', 'xlsx', 'pptx'].includes(chooseFormat(artifact))) {
    const refuse = () => new JudgmentInputError('unsupported-input');
    if (buffer.byteLength > 8 * 1024 * 1024) throw refuse();
    const JSZip = await loadJsZip();
    let zip: Awaited<ReturnType<typeof JSZip.loadAsync>>;
    try { zip = await JSZip.loadAsync(buffer); } catch { throw refuse(); }
    const entries = Object.values(zip.files);
    if (entries.length > 256) throw refuse();
    let expandedBytes = 0;
    const sourceTexts: string[] = [];
    for (const entry of entries) {
      if (entry.dir || !/\.(xml|rels)$/i.test(entry.name)) continue;
      // Stream every relevant entry with one aggregate expansion budget. A pause
      // stops decompression immediately when completeness cannot be guaranteed.
      const xml = await new Promise<string>((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        const stream = entry.nodeStream('nodebuffer');
        stream.on('data', (chunk: Uint8Array) => {
          expandedBytes += chunk.byteLength;
          if (expandedBytes > 750_000) { stream.pause(); reject(refuse()); return; }
          chunks.push(chunk);
        }).on('error', () => reject(refuse()))
          .on('end', () => resolve(Buffer.concat(chunks).toString('utf-8'))).resume();
      });
      const decode = (value: string) => value.replace(
        /&(?:nbsp|amp|lt|gt|quot|#[xX]([0-9a-fA-F]+)|#(\d+));/g,
        (entity, hex: string | undefined, decimal: string | undefined) => {
          if (hex !== undefined || decimal !== undefined) {
            const code = Number.parseInt(hex ?? decimal!, hex ? 16 : 10);
            if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw refuse();
            return String.fromCodePoint(code);
          }
          return HTML_ENTITIES[entity] ?? entity;
        },
      );
      const text = decode([stripAngleTags(xml, true), ...Array.from(xml.matchAll(/=["']([^"']*)["']/g), match => match[1] ?? '')].join(' '));
      assertJudgmentInput({ xml, text });
      sourceTexts.push(text);
    }
    return sourceTexts.join('\n');
  }
  return original;
}

export async function extractKnowledgeArtifact(
  artifact: Pick<ArtifactRecord, 'id' | 'mimeType' | 'filename'>,
  buffer: Buffer,
  owner: KnowledgeExtractionOwner = createKnowledgeExtractionOwner(),
): Promise<KnowledgeExtractionResult> {
  return withConfiguredDecisionModelPolicy(async () => {
    const extracted = await extractArtifactUnderPolicy(artifact, buffer, owner);
    owner.assertCurrent();
    // Readability is decided once here and stored with the extractor version, so
    // compile, search and reindex read the field instead of asking again.
    const readable = typeof extracted.metadata.readable === 'boolean'
      ? extracted.metadata.readable : newKnowledgeExtractionIsReadable(extracted);
    const existing = Array.isArray(extracted.metadata.limitations) ? extracted.metadata.limitations.filter((line): line is string => typeof line === 'string') : [];
    const cut = searchTextLimitations(extracted.structure as Parameters<typeof searchTextLimitations>[0]).filter((line) => !existing.includes(line));
    const extraction = { ...extracted, metadata: { ...extracted.metadata, ...(cut.length ? { limitations: [...existing, ...cut] } : {}),
      readable, extractorVersion: KNOWLEDGE_EXTRACTOR_VERSION } };
    return isClassicOperation() ? { ...extraction, metadata: { ...extraction.metadata,
      provenance: 'classic', semanticAssessment: 'not-evaluated' } } : extraction;
  });
}

async function extractArtifactUnderPolicy(
  artifact: Pick<ArtifactRecord, 'id' | 'mimeType' | 'filename'>,
  buffer: Buffer,
  owner: KnowledgeExtractionOwner,
): Promise<KnowledgeExtractionResult> {
  owner.assertCurrent();
  const format = chooseFormat(artifact);
  switch (format) {
    case 'html':
      return await extractHtml(buffer, owner);
    case 'markdown':
      return extractTextLike(buffer, 'markdown', 'markdown');
    case 'json':
      return extractJson(buffer);
    case 'csv':
      return extractDelimited(buffer, ',', 'csv');
    case 'tsv':
      return extractDelimited(buffer, '\t', 'tsv');
    case 'xml':
      return extractXml(buffer);
    case 'yaml':
      return extractYaml(buffer);
    case 'docx':
      return extractOffice(buffer, 'docx', extractDocx);
    case 'xlsx':
      return extractOffice(buffer, 'xlsx', extractXlsx);
    case 'pptx':
      return extractOffice(buffer, 'pptx', extractPptx);
    case 'pdf':
      // PDFs must reject when no readable text can be extracted. extractPdf already
      // performs its own pdfjs -> raw-stream fallbacks internally and only throws as a
      // terminal failure; do NOT wrap it in the office text fallback. Decoding PDF binary
      // as text yields garbage and would swallow 'PDF extraction failed', which callers
      // rely on to know OCR / a dedicated PDF provider is required.
      return extractPdf(buffer, owner);
    case 'text':
      return extractTextLike(buffer, 'text', 'text');
    default:
      return {
        extractorId: 'binary-fallback',
        format: 'unknown',
        title: artifact.filename ?? artifact.id,
        summary: `Stored artifact ${artifact.filename ?? artifact.id} (${artifact.mimeType}) has no specialized in-core extractor yet.`,
        sections: [],
        links: [],
        estimatedTokens: 1,
        structure: {
          mimeType: artifact.mimeType,
        },
        metadata: {
          limitations: ['No specialized extractor matched this artifact type.'],
        },
      };
  }
}
