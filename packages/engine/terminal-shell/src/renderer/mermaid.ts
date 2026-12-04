/**
 * Native terminal Mermaid diagram renderer (pure TypeScript, zero external dependencies).
 *
 * Supports:
 * - `flowchart` / `graph` (TD/TB/BT/LR/RL): box-drawing nodes + directional arrows + edge labels + chained edges
 * - `sequenceDiagram`: vertical participant lifelines + labeled solid/dashed arrows
 * - `stateDiagram` / `stateDiagram-v2`: state boxes + transitions (`[*]`, `A --> B : label`)
 * - `pie`: horizontal Unicode bar chart with percentages
 *
 * Unsupported diagram types (e.g. `gantt`, `erDiagram`, `gitGraph`) and narrow viewports
 * (`width < 20`) return `null` so `renderMarkdownTracked` falls back cleanly to a
 * syntax-highlighted fenced code block.
 * Supports optional OSC 8 clickable labels when a diagram defines `click <node> "<url>"`.
 */
import type { Line } from '@goodvibes/engine/platform/platform/types';
import { createStyledCell } from '@goodvibes/engine/platform/platform/types/grid';
import {
  getDisplayWidth,
  padDisplayEnd,
  truncateDisplay,
} from '@goodvibes/engine/platform/platform/utils/terminal-width';
import { safeTerminalLink, stripDangerousAnsi } from '../ansi-sanitize.js';
import { activeTokens } from './theme.js';

export interface MermaidTextSpan {
  readonly text: string;
  readonly linkUrl?: string | undefined;
}

export interface MermaidRenderedRow {
  readonly text: string;
  /** Optional safe OSC 8 URL bound to the entire row via its owning node ID. */
  readonly linkUrl?: string | undefined;
  /** Optional spans when a single row contains multiple independently linked nodes. */
  readonly spans?: readonly MermaidTextSpan[] | undefined;
}

export interface MermaidRenderResult {
  readonly kind: 'flowchart' | 'sequence' | 'state' | 'pie';
  readonly lines: readonly string[];
  /** Structured rows carrying explicit per-row / per-span OSC 8 link ownership. */
  readonly rows?: readonly MermaidRenderedRow[] | undefined;
  /** Optional OSC 8 link map (`nodeId -> safe URL`) from `click` directives. */
  readonly links: ReadonlyMap<string, string>;
}

const MIN_RENDER_WIDTH = 20;
const CLICK_DIRECTIVE_RE = /^click\s+([A-Za-z0-9_.-]+)\s+"([^"]+)"(?:\s+"([^"]*)")?$/i;
const ARROW_PRECEDING_DELIM_RE = /[\s\]\)\}"']/;
const SGR_SEQUENCE_RE = /\x1b\[[0-9;]*m/g;

function stripAllAnsi(text: string): string {
  return stripDangerousAnsi(text).replace(SGR_SEQUENCE_RE, '');
}

function stripTrailingSemicolons(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 59) {
    end--;
  }
  return value.slice(0, end);
}

type ArrowScanToken = '-->' | '==>' | '.->' | '-.->' | '---' | '|';

/**
 * Monotonic `indexOf` cache for a single flowchart line. Because `parseFlowchartChain`
 * advances `from` left-to-right, every token scan touches each character of the line
 * at most once, keeping arrow matching strictly O(N) even on pathological inputs.
 */
class LineTokenScanner {
  private readonly cache = new Map<ArrowScanToken, number>();

  constructor(private readonly line: string) {}

  next(token: ArrowScanToken, from: number): number {
    const cached = this.cache.get(token);
    if (cached === -1) return -1;
    if (cached !== undefined && cached >= from) return cached;
    const found = this.line.indexOf(token, from);
    this.cache.set(token, found);
    return found;
  }
}

function parseClickDirectives(rawLines: readonly string[]): Map<string, string> {
  const links = new Map<string, string>();
  for (const line of rawLines) {
    const m = CLICK_DIRECTIVE_RE.exec(line.trim());
    if (!m) continue;
    const safe = safeTerminalLink(m[2]!);
    if (safe) links.set(m[1]!, safe);
  }
  return links;
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanNodeLabel(raw: string): { readonly id: string; readonly label: string } {
  const trimmed = stripTrailingSemicolons(raw.trim()).trim();
  const shapeMatch = /^([A-Za-z0-9_.-]+)\s*(?:\[\[([^\]]+)\]\]|\(\(([^)]+)\)\)|\{\{([^}]+)\}\}|\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\})/.exec(trimmed);
  if (shapeMatch) {
    const id = shapeMatch[1]!;
    const rawLabel = shapeMatch[2]
      ?? shapeMatch[3]
      ?? shapeMatch[4]
      ?? shapeMatch[5]
      ?? shapeMatch[6]
      ?? shapeMatch[7]
      ?? id;
    return { id, label: stripSurroundingQuotes(rawLabel) };
  }
  const bare = stripSurroundingQuotes(trimmed);
  return { id: bare, label: bare };
}

function makeRow(text: string, linkUrl?: string): MermaidRenderedRow {
  return linkUrl ? { text, linkUrl } : { text };
}

function makeSpanRow(spans: readonly MermaidTextSpan[]): MermaidRenderedRow {
  const text = spans.map((span) => span.text).join('');
  const hasAnyLink = spans.some((span) => span.linkUrl !== undefined);
  return hasAnyLink ? { text, spans } : { text };
}

function boxNodeRows(label: string, maxInnerWidth: number, linkUrl?: string): MermaidRenderedRow[] {
  const safeMax = Math.max(1, maxInnerWidth);
  const text = truncateDisplay(label, safeMax);
  const inner = getDisplayWidth(text) + 2;
  return [
    makeRow(`┌${'─'.repeat(inner)}┐`, linkUrl),
    makeRow(`│ ${text} │`, linkUrl),
    makeRow(`└${'─'.repeat(inner)}┘`, linkUrl),
  ];
}

interface MatchedArrow {
  readonly length: number;
  readonly label?: string | undefined;
  readonly dashed: boolean;
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function hasEmbeddedArrowOrPipe(scanner: LineTokenScanner, start: number, end: number): boolean {
  for (const token of ['-->', '==>', '-.->', '---', '|'] as const) {
    const idx = scanner.next(token, start);
    if (idx !== -1 && idx < end) return true;
  }
  return false;
}

function matchInlineArrow(
  line: string,
  pos: number,
  openLen: number,
  closer: '-->' | '==>' | '.->' | '---',
  forbiddenFirstA: string,
  forbiddenFirstB: string,
  dashed: boolean,
  scanner: LineTokenScanner,
): MatchedArrow | null {
  let start = pos + openLen;
  while (start < line.length && isHorizontalSpace(line[start])) start++;
  if (start >= line.length) return null;
  const first = line[start]!;
  if (first === '\r' || first === '\n' || first === '|' || first === forbiddenFirstA || first === forbiddenFirstB) {
    return null;
  }
  const closeIdx = scanner.next(closer, start);
  if (closeIdx === -1) return null;
  if (hasEmbeddedArrowOrPipe(scanner, start, closeIdx)) return null;
  const rawLabel = line.slice(start, closeIdx).trim();
  if (!rawLabel) return null;
  const label = stripSurroundingQuotes(rawLabel);
  return {
    length: closeIdx + closer.length - pos,
    ...(label ? { label } : {}),
    dashed,
  };
}

function matchArrowAt(line: string, pos: number, scanner: LineTokenScanner): MatchedArrow | null {
  const c0 = line[pos];
  if (c0 !== '-' && c0 !== '=') return null;

  let stdLen = 0;
  let stdDashed = false;
  if (c0 === '-') {
    if (line.startsWith('-.->', pos)) {
      stdLen = 4;
      stdDashed = true;
    } else if (line.startsWith('-->', pos) || line.startsWith('---', pos)) {
      stdLen = 3;
    }
  } else if (line.startsWith('==>', pos)) {
    stdLen = 3;
  }

  if (stdLen > 0) {
    let idx = pos + stdLen;
    while (idx < line.length && isHorizontalSpace(line[idx])) idx++;
    if (line[idx] === '|') {
      const closePipe = scanner.next('|', idx + 1);
      if (closePipe > idx + 1) {
        const rawLabel = line.slice(idx + 1, closePipe).trim();
        const label = rawLabel ? stripSurroundingQuotes(rawLabel) : undefined;
        return {
          length: closePipe + 1 - pos,
          ...(label ? { label } : {}),
          dashed: stdDashed,
        };
      }
    }
    return {
      length: stdLen,
      dashed: stdDashed,
    };
  }

  // Inline labeled arrows require a delimiter before `--` / `==` / `-.` so hyphenated
  // node identifiers like `my--node` are never split mid-identifier.
  const prev = pos > 0 ? line[pos - 1]! : '';
  if (prev !== '' && !ARROW_PRECEDING_DELIM_RE.test(prev)) return null;

  if (c0 === '-') {
    if (line.startsWith('-.', pos)) {
      return matchInlineArrow(line, pos, 2, '.->', '.', '>', true, scanner);
    }
    if (line.startsWith('--', pos)) {
      return (
        matchInlineArrow(line, pos, 2, '-->', '-', '>', false, scanner)
        ?? matchInlineArrow(line, pos, 2, '---', '-', '>', false, scanner)
      );
    }
    return null;
  }

  if (line.startsWith('==', pos)) {
    return matchInlineArrow(line, pos, 2, '==>', '=', '>', false, scanner);
  }
  return null;
}

interface ParsedFlowEdge {
  readonly from: { readonly id: string; readonly label: string };
  readonly to: { readonly id: string; readonly label: string };
  readonly label?: string | undefined;
  readonly dashed: boolean;
}

/**
 * Parse a flowchart line into one or more sequential edges, supporting chained edges
 * (`A --> B --> C`) and inline labeled arrows (`A -- yes --> B`) while ignoring arrow
 * characters nested inside quoted strings or node shape brackets.
 */
function parseFlowchartChain(line: string): ParsedFlowEdge[] {
  const nodes: string[] = [];
  const arrows: Array<{ readonly label?: string | undefined; readonly dashed: boolean }> = [];
  const scanner = new LineTokenScanner(line);

  let segmentStart = 0;
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;
    if (quote !== null) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === ']' || ch === ')' || ch === '}') {
      if (depth > 0) depth--;
      i++;
      continue;
    }

    if (depth === 0) {
      const matched = matchArrowAt(line, i, scanner);
      if (matched) {
        nodes.push(line.slice(segmentStart, i).trim());
        arrows.push({
          ...(matched.label ? { label: matched.label } : {}),
          dashed: matched.dashed,
        });
        i += matched.length;
        segmentStart = i;
        continue;
      }
    }
    i++;
  }

  if (arrows.length === 0) return [];
  nodes.push(line.slice(segmentStart).trim());

  const parsed: ParsedFlowEdge[] = [];
  for (let idx = 0; idx < arrows.length; idx++) {
    const rawFrom = nodes[idx] ?? '';
    const rawTo = nodes[idx + 1] ?? '';
    if (!rawFrom || !rawTo) continue;
    const from = cleanNodeLabel(rawFrom);
    const to = cleanNodeLabel(rawTo);
    if (!from.id || !to.id) continue;
    const arrow = arrows[idx]!;
    parsed.push({
      from,
      to,
      ...(arrow.label ? { label: arrow.label } : {}),
      dashed: arrow.dashed,
    });
  }
  return parsed;
}

function renderFlowchart(rawLines: readonly string[], width: number, links: ReadonlyMap<string, string>): MermaidRenderResult | null {
  const header = rawLines[0]?.trim() ?? '';
  const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
  const direction = (dirMatch?.[1] ?? 'TD').toUpperCase();
  const horizontal = direction === 'LR' || direction === 'RL';

  interface Edge {
    readonly from: string;
    readonly to: string;
    readonly label?: string | undefined;
    readonly dashed: boolean;
  }

  const labels = new Map<string, string>();
  const order: string[] = [];
  const edges: Edge[] = [];
  const register = (id: string, label: string): void => {
    if (!labels.has(id)) {
      order.push(id);
      labels.set(id, label);
    } else if (label !== id && labels.get(id) === id) {
      labels.set(id, label);
    }
  };

  for (const raw of rawLines.slice(1)) {
    const line = stripTrailingSemicolons(raw.trim()).trim();
    if (!line || line.startsWith('%%') || /^subgraph\b|^end$|^classDef\b|^class\b|^style\b|^click\b|^linkStyle\b|^direction\b/i.test(line)) {
      continue;
    }
    const chainEdges = parseFlowchartChain(line);
    if (chainEdges.length > 0) {
      for (const edge of chainEdges) {
        register(edge.from.id, edge.from.label);
        register(edge.to.id, edge.to.label);
        edges.push({
          from: edge.from.id,
          to: edge.to.id,
          ...(edge.label ? { label: edge.label } : {}),
          dashed: edge.dashed,
        });
      }
      continue;
    }
    const standalone = cleanNodeLabel(line);
    if (standalone.id && standalone.id !== line) {
      register(standalone.id, standalone.label);
    }
  }

  if (order.length === 0) return null;

  const maxInner = Math.max(4, Math.min(36, width - 14));
  const rows: MermaidRenderedRow[] = [];

  if (horizontal && edges.length > 0 && order.length <= 6) {
    // Compact horizontal chain view when width allows
    for (const edge of edges) {
      const fromText = `[${labels.get(edge.from) ?? edge.from}]`;
      const toText = `[${labels.get(edge.to) ?? edge.to}]`;
      const arrow = edge.label
        ? (edge.dashed ? ` ┄(${edge.label})┄▶ ` : ` ─(${edge.label})─▶ `)
        : (edge.dashed ? ' ┄┄▶ ' : ' ──▶ ');
      const fromLink = links.get(edge.from);
      const toLink = links.get(edge.to);
      rows.push(makeSpanRow([
        { text: fromText, ...(fromLink ? { linkUrl: fromLink } : {}) },
        { text: arrow },
        { text: toText, ...(toLink ? { linkUrl: toLink } : {}) },
      ]));
    }
    return { kind: 'flowchart', lines: rows.map((r) => r.text), rows, links };
  }

  // Vertical top-down box layout with directional connectors
  if (edges.length === 0) {
    for (const id of order) {
      rows.push(...boxNodeRows(labels.get(id) ?? id, maxInner, links.get(id)));
    }
    return { kind: 'flowchart', lines: rows.map((r) => r.text), rows, links };
  }

  const emitted = new Set<string>();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    const fromLabel = labels.get(edge.from) ?? edge.from;
    const toLabel = labels.get(edge.to) ?? edge.to;
    const fromLink = links.get(edge.from);
    const toLink = links.get(edge.to);

    if (!emitted.has(edge.from)) {
      rows.push(...boxNodeRows(fromLabel, maxInner, fromLink));
      emitted.add(edge.from);
    } else {
      rows.push(makeSpanRow([
        { text: '  ' },
        { text: `(${truncateDisplay(fromLabel, maxInner)})`, ...(fromLink ? { linkUrl: fromLink } : {}) },
      ]));
    }
    const stem = edge.dashed ? '┆' : '│';
    rows.push(makeRow(edge.label ? `   ${stem} ${edge.label}` : `   ${stem}`));
    rows.push(makeRow('   ▼'));
    if (!emitted.has(edge.to)) {
      rows.push(...boxNodeRows(toLabel, maxInner, toLink));
      emitted.add(edge.to);
    } else {
      rows.push(makeSpanRow([
        { text: '  ↪ ' },
        { text: `[${truncateDisplay(toLabel, maxInner)}]`, ...(toLink ? { linkUrl: toLink } : {}) },
      ]));
    }
    if (i < edges.length - 1) rows.push(makeRow(''));
  }

  return { kind: 'flowchart', lines: rows.map((r) => r.text), rows, links };
}

function renderSequenceDiagram(rawLines: readonly string[], width: number, links: ReadonlyMap<string, string>): MermaidRenderResult | null {
  const participants: string[] = [];
  const labels = new Map<string, string>();
  interface Msg { readonly from: string; readonly to: string; readonly text: string; readonly dashed: boolean }
  const messages: Msg[] = [];

  const ensure = (id: string, label?: string): void => {
    if (!labels.has(id)) {
      participants.push(id);
      labels.set(id, label ?? id);
    } else if (label) {
      labels.set(id, label);
    }
  };

  for (const raw of rawLines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%') || /^autonumber\b|^click\b/i.test(line)) continue;
    const partMatch = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (partMatch) {
      ensure(partMatch[1]!, partMatch[2]?.trim());
      continue;
    }
    const msgMatch = /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (msgMatch) {
      ensure(msgMatch[1]!);
      ensure(msgMatch[3]!);
      messages.push({
        from: msgMatch[1]!,
        to: msgMatch[3]!,
        dashed: msgMatch[2]!.startsWith('--'),
        text: msgMatch[4]!.trim(),
      });
    }
  }

  if (participants.length === 0) return null;

  const availWidth = Math.max(10, width - 10);
  const colSpacing = Math.max(8, Math.min(24, Math.floor(availWidth / Math.max(1, participants.length))));
  const rows: MermaidRenderedRow[] = [];

  const headerSpans: MermaidTextSpan[] = [];
  for (let idx = 0; idx < participants.length; idx++) {
    const id = participants[idx]!;
    const rawLabel = labels.get(id) ?? id;
    const boxText = `[${truncateDisplay(rawLabel, Math.max(1, colSpacing - 3))}]`;
    const linkUrl = links.get(id);
    headerSpans.push({ text: boxText, ...(linkUrl ? { linkUrl } : {}) });
    if (idx < participants.length - 1) {
      const padLen = Math.max(1, colSpacing - getDisplayWidth(boxText));
      headerSpans.push({ text: ' '.repeat(padLen) });
    }
  }
  rows.push(makeSpanRow(headerSpans));

  const lifelineRowText = participants
    .map((_, idx) => (idx < participants.length - 1 ? padDisplayEnd('  │', colSpacing) : '  │'))
    .join('');
  const lifelineRow = makeRow(lifelineRowText);
  rows.push(lifelineRow);

  for (const msg of messages) {
    const fromIdx = participants.indexOf(msg.from);
    const toIdx = participants.indexOf(msg.to);
    const arrow = msg.dashed ? '┄┄▶' : '──▶';
    if (fromIdx === toIdx) {
      const fromLink = links.get(msg.from);
      rows.push(makeSpanRow([
        { text: '  ' },
        { text: labels.get(msg.from) ?? msg.from, ...(fromLink ? { linkUrl: fromLink } : {}) },
        { text: ` ↻ ${msg.text}` },
      ]));
    } else if (fromIdx < toIdx) {
      const pad = ' '.repeat(fromIdx * colSpacing + 2);
      const span = Math.max(3, (toIdx - fromIdx) * colSpacing - 2);
      const lineChar = msg.dashed ? '┄' : '─';
      const label = msg.text ? ` ${msg.text} ` : '';
      const labelWidth = getDisplayWidth(label);
      const bar = labelWidth < span - 1
        ? `${lineChar}${label}${lineChar.repeat(Math.max(1, span - labelWidth - 2))}▶`
        : `${arrow} ${msg.text}`;
      rows.push(makeRow(`${pad}${bar}`));
    } else {
      const pad = ' '.repeat(toIdx * colSpacing + 2);
      const span = Math.max(3, (fromIdx - toIdx) * colSpacing - 2);
      const lineChar = msg.dashed ? '┄' : '─';
      const label = msg.text ? ` ${msg.text} ` : '';
      const labelWidth = getDisplayWidth(label);
      const bar = labelWidth < span - 1
        ? `◀${lineChar.repeat(Math.max(1, span - labelWidth - 2))}${label}${lineChar}`
        : `◀${msg.dashed ? '┄┄' : '──'} ${msg.text}`;
      rows.push(makeRow(`${pad}${bar}`));
    }
    rows.push(lifelineRow);
  }

  return { kind: 'sequence', lines: rows.map((r) => r.text), rows, links };
}

function renderStateDiagram(rawLines: readonly string[], width: number, links: ReadonlyMap<string, string>): MermaidRenderResult | null {
  interface Transition {
    readonly from: string;
    readonly to: string;
    readonly fromId?: string | undefined;
    readonly toId?: string | undefined;
    readonly label?: string | undefined;
  }

  const transitions: Transition[] = [];
  for (const raw of rawLines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%') || /^direction\b|^click\b/i.test(line)) continue;
    const m = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (!m) continue;
    const isStart = m[1] === '[*]';
    const isEnd = m[2] === '[*]';
    const from = isStart ? '● Start' : m[1]!;
    const to = isEnd ? '◉ End' : m[2]!;
    const label = m[3]?.trim();
    transitions.push({
      from,
      to,
      ...(!isStart ? { fromId: m[1]! } : {}),
      ...(!isEnd ? { toId: m[2]! } : {}),
      ...(label ? { label } : {}),
    });
  }
  if (transitions.length === 0) return null;

  const maxLabel = Math.max(4, Math.min(32, width - 20));
  const rows: MermaidRenderedRow[] = [];
  for (const tr of transitions) {
    const left = tr.fromId === undefined ? tr.from : `[${tr.from}]`;
    const right = tr.toId === undefined ? tr.to : `[${tr.to}]`;
    const middle = tr.label
      ? ` ─(${truncateDisplay(tr.label, maxLabel)})─▶ `
      : ' ───▶ ';
    const fromLink = tr.fromId ? links.get(tr.fromId) : undefined;
    const toLink = tr.toId ? links.get(tr.toId) : undefined;
    rows.push(makeSpanRow([
      { text: left, ...(fromLink ? { linkUrl: fromLink } : {}) },
      { text: middle },
      { text: right, ...(toLink ? { linkUrl: toLink } : {}) },
    ]));
  }
  return { kind: 'state', lines: rows.map((r) => r.text), rows, links };
}

function renderPieChart(rawLines: readonly string[], width: number, links: ReadonlyMap<string, string>): MermaidRenderResult | null {
  let title = '';
  const slices: Array<{ readonly label: string; readonly value: number }> = [];
  for (const raw of rawLines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) continue;
    const titleMatch = /^title\s+(.+)$/i.exec(line);
    if (titleMatch) {
      title = titleMatch[1]!.trim();
      continue;
    }
    const sliceMatch = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line);
    if (sliceMatch) {
      const value = Number(sliceMatch[2]);
      if (Number.isFinite(value) && value >= 0) {
        slices.push({ label: sliceMatch[1]!, value });
      }
    }
  }
  if (slices.length === 0) return null;

  const total = slices.reduce((sum, s) => sum + s.value, 0) || 1;
  const availWidth = Math.max(10, width - 10);
  const maxLabelWidth = Math.max(4, Math.min(24, Math.max(...slices.map((s) => getDisplayWidth(s.label)))));
  const barWidth = Math.max(4, Math.min(32, availWidth - maxLabelWidth - 18));
  const rows: MermaidRenderedRow[] = [];
  if (title) rows.push(makeRow(title));
  for (const slice of slices) {
    const pct = (slice.value / total) * 100;
    const filled = Math.max(0, Math.min(barWidth, Math.round((slice.value / total) * barWidth)));
    const bar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);
    const lbl = padDisplayEnd(truncateDisplay(slice.label, maxLabelWidth), maxLabelWidth);
    const sliceLink = links.get(slice.label);
    const suffix = `  ${bar}  ${pct.toFixed(1).padStart(5)}% (${slice.value})`;
    rows.push(sliceLink
      ? makeSpanRow([{ text: lbl, linkUrl: sliceLink }, { text: suffix }])
      : makeRow(`${lbl}${suffix}`));
  }
  return { kind: 'pie', lines: rows.map((r) => r.text), rows, links };
}

/**
 * Parse and render a Mermaid diagram source string into Unicode/ASCII terminal lines.
 * Returns `null` when the viewport is too narrow (`width < 20`), the diagram type is
 * unsupported, or the source cannot be parsed cleanly.
 */
export function renderMermaidAscii(source: string, width: number): MermaidRenderResult | null {
  if (width < MIN_RENDER_WIDTH) return null;
  const rawNonEmpty = source
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith('%%'));
  if (rawNonEmpty.length === 0) return null;

  // Parse click directives on raw lines before ANSI stripping so URLs carrying
  // embedded escape/control bytes are rejected by safeTerminalLink rather than rewritten.
  const links = parseClickDirectives(rawNonEmpty);
  const nonEmpty = rawNonEmpty
    .map((line) => stripAllAnsi(line).trimEnd())
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith('%%'));
  if (nonEmpty.length === 0) return null;

  const first = nonEmpty[0]!.trim();

  if (/^(?:flowchart|graph)\b/i.test(first)) {
    return renderFlowchart(nonEmpty, width, links);
  }
  if (/^sequenceDiagram\b/i.test(first)) {
    return renderSequenceDiagram(nonEmpty, width, links);
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(first)) {
    return renderStateDiagram(nonEmpty, width, links);
  }
  if (/^pie\b/i.test(first)) {
    return renderPieChart(nonEmpty, width, links);
  }
  return null;
}

/**
 * Render a Mermaid fenced block into styled terminal `Line[]` cells (with OSC 8
 * link metadata on clicked node labels when declared via `click <node> "<url>"`).
 * Returns `null` if the diagram is unsupported or the viewport is narrower than 20 columns
 * so the caller can fall back cleanly to `renderCodeBlock`.
 */
export function renderMermaidBlock(codeLines: readonly string[], width: number): Line[] | null {
  if (width < MIN_RENDER_WIDTH) return null;
  const rendered = renderMermaidAscii(codeLines.join('\n'), width);
  if (!rendered) return null;

  const tk = activeTokens();
  const indent = 5;
  const rightGutter = 5;
  const innerWidth = Math.max(1, width - indent - rightGutter);
  const lines: Line[] = [];

  const toLine = (segments: readonly MermaidTextSpan[], fg: string): Line => {
    const cells: Line = [];
    for (let i = 0; i < indent; i++) cells.push(createStyledCell(' ', { fg: tk.text }));
    let col = indent;
    let lastContentCellIndex = -1;

    outer: for (const segment of segments) {
      const linkUrl = segment.linkUrl;
      const sanitizedText = stripAllAnsi(segment.text);
      for (const ch of sanitizedText) {
        const cp = ch.codePointAt(0) ?? 0;
        if (cp < 32 || (cp >= 0x7f && cp <= 0x9f)) continue;
        const w = getDisplayWidth(ch);
        if (w === 0) {
          // Attach printable zero-width combining marks and variation selectors to the
          // preceding cell rather than allocating a phantom width-1 cell.
          if (lastContentCellIndex >= 0) {
            cells[lastContentCellIndex]!.char += ch;
          }
          continue;
        }
        if (col + w > indent + innerWidth) break outer;
        lastContentCellIndex = cells.length;
        cells.push(createStyledCell(ch, { fg, ...(linkUrl ? { link: linkUrl } : {}) }));
        for (let pad = 1; pad < w; pad++) {
          cells.push(createStyledCell('', { fg, ...(linkUrl ? { link: linkUrl } : {}) }));
        }
        col += w;
      }
    }

    while (cells.length < width) cells.push(createStyledCell(' ', { fg: tk.text }));
    return cells;
  };

  lines.push(toLine([{ text: `mermaid · ${rendered.kind}` }], tk.textMuted));

  const renderedRows: readonly MermaidRenderedRow[] = rendered.rows
    ?? rendered.lines.map((text) => ({ text }));

  for (const row of renderedRows) {
    const isStructural = /^[┌┐│└┘┆▼─┄\s]+$/.test(row.text);
    const segments: readonly MermaidTextSpan[] = row.spans
      ?? [{ text: row.text, ...(row.linkUrl ? { linkUrl: row.linkUrl } : {}) }];
    lines.push(toLine(segments, isStructural ? tk.accent : tk.text));
  }

  if (rendered.links.size > 0) {
    for (const [nodeId, url] of rendered.links.entries()) {
      lines.push(toLine([{ text: `↗ ${nodeId}: ${url}`, linkUrl: url }], tk.accent));
    }
  }
  return lines;
}
