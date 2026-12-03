/**
 * Native terminal Mermaid diagram renderer (pure TypeScript, zero external dependencies).
 *
 * Supports:
 * - `flowchart` / `graph` (TD/TB/LR/RL): box-drawing nodes + directional arrows + edge labels
 * - `sequenceDiagram`: vertical participant lifelines + labeled solid/dashed arrows
 * - `stateDiagram` / `stateDiagram-v2`: state boxes + transitions (`[*]`, `A --> B : label`)
 * - `pie`: horizontal Unicode bar chart with percentages
 *
 * Unsupported diagram types (e.g. `gantt`, `erDiagram`, `gitGraph`) return `null` so
 * `renderMarkdownTracked` falls back cleanly to a syntax-highlighted fenced code block.
 * Supports optional OSC 8 clickable labels when a diagram defines `click <node> "<url>"`.
 */
import type { Line } from '@goodvibes/engine/platform/platform/types';
import { createStyledCell } from '@goodvibes/engine/platform/platform/types/grid';
import { getDisplayWidth } from '@goodvibes/engine/platform/platform/utils/terminal-width';
import { safeTerminalLink } from '../ansi-sanitize.js';
import { activeTokens } from './theme.js';

export interface MermaidRenderResult {
  readonly kind: 'flowchart' | 'sequence' | 'state' | 'pie';
  readonly lines: readonly string[];
  /** Optional OSC 8 link map (`nodeId -> safe URL`) from `click` directives. */
  readonly links: ReadonlyMap<string, string>;
}

const CLICK_DIRECTIVE_RE = /^click\s+([A-Za-z0-9_.-]+)\s+"([^"]+)"(?:\s+"([^"]*)")?$/i;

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

function cleanNodeLabel(raw: string): { readonly id: string; readonly label: string } {
  const trimmed = raw.trim();
  const shapeMatch = /^([A-Za-z0-9_.-]+)\s*(?:\[\[([^\]]+)\]\]|\(\(([^)]+)\)\)|\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\})/.exec(trimmed);
  if (shapeMatch) {
    const id = shapeMatch[1]!;
    const label = (shapeMatch[2] ?? shapeMatch[3] ?? shapeMatch[4] ?? shapeMatch[5] ?? shapeMatch[6] ?? id)
      .trim()
      .replace(/^["']|["']$/g, '');
    return { id, label };
  }
  const bare = trimmed.replace(/^["']|["']$/g, '');
  return { id: bare, label: bare };
}

function boxNode(label: string, maxInnerWidth: number): string[] {
  const text = label.length > maxInnerWidth ? `${label.slice(0, Math.max(1, maxInnerWidth - 1))}…` : label;
  const inner = text.length + 2;
  return [
    `┌${'─'.repeat(inner)}┐`,
    `│ ${text} │`,
    `└${'─'.repeat(inner)}┘`,
  ];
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

  const edgeRe = /^(.+?)\s*(-->|==>|-\.->|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/;
  for (const raw of rawLines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%') || /^subgraph\b|^end$|^classDef\b|^class\b|^style\b|^click\b/i.test(line)) {
      continue;
    }
    const edgeMatch = edgeRe.exec(line);
    if (edgeMatch) {
      const from = cleanNodeLabel(edgeMatch[1]!);
      const arrow = edgeMatch[2]!;
      const edgeLabel = edgeMatch[3]?.trim();
      const to = cleanNodeLabel(edgeMatch[4]!);
      register(from.id, from.label);
      register(to.id, to.label);
      edges.push({
        from: from.id,
        to: to.id,
        ...(edgeLabel ? { label: edgeLabel } : {}),
        dashed: arrow === '-.->',
      });
      continue;
    }
    const standalone = cleanNodeLabel(line);
    if (standalone.id && standalone.id !== line) {
      register(standalone.id, standalone.label);
    }
  }

  if (order.length === 0) return null;

  const maxInner = Math.max(10, Math.min(36, width - 16));
  const out: string[] = [];

  if (horizontal && edges.length > 0 && order.length <= 6) {
    // Compact horizontal chain view when width allows
    const chain = edges.map((edge) => {
      const fromLbl = `[${labels.get(edge.from) ?? edge.from}]`;
      const toLbl = `[${labels.get(edge.to) ?? edge.to}]`;
      const arrow = edge.label
        ? (edge.dashed ? ` ┄(${edge.label})┄▶ ` : ` ─(${edge.label})─▶ `)
        : (edge.dashed ? ' ┄┄▶ ' : ' ──▶ ');
      return `${fromLbl}${arrow}${toLbl}`;
    });
    for (const row of chain) out.push(row);
    return { kind: 'flowchart', lines: out, links };
  }

  // Vertical top-down box layout with directional connectors
  if (edges.length === 0) {
    for (const id of order) {
      out.push(...boxNode(labels.get(id) ?? id, maxInner));
    }
    return { kind: 'flowchart', lines: out, links };
  }

  const emitted = new Set<string>();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    if (!emitted.has(edge.from)) {
      out.push(...boxNode(labels.get(edge.from) ?? edge.from, maxInner));
      emitted.add(edge.from);
    } else {
      out.push(`  (${labels.get(edge.from) ?? edge.from})`);
    }
    const stem = edge.dashed ? '┆' : '│';
    out.push(edge.label ? `   ${stem} ${edge.label}` : `   ${stem}`);
    out.push('   ▼');
    if (!emitted.has(edge.to)) {
      out.push(...boxNode(labels.get(edge.to) ?? edge.to, maxInner));
      emitted.add(edge.to);
    } else {
      out.push(`  ↪ [${labels.get(edge.to) ?? edge.to}]`);
    }
    if (i < edges.length - 1) out.push('');
  }

  return { kind: 'flowchart', lines: out, links };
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

  const colSpacing = Math.max(14, Math.min(24, Math.floor(Math.max(40, width - 12) / Math.max(1, participants.length))));
  const out: string[] = [];

  const headerRow = participants
    .map((id) => `[${(labels.get(id) ?? id).slice(0, colSpacing - 3)}]`.padEnd(colSpacing))
    .join('')
    .trimEnd();
  out.push(headerRow);
  const lifelineRow = participants.map(() => '  │'.padEnd(colSpacing)).join('').trimEnd();
  out.push(lifelineRow);

  for (const msg of messages) {
    const fromIdx = participants.indexOf(msg.from);
    const toIdx = participants.indexOf(msg.to);
    const arrow = msg.dashed ? '┄┄▶' : '──▶';
    if (fromIdx === toIdx) {
      out.push(`  ${labels.get(msg.from) ?? msg.from} ↻ ${msg.text}`);
    } else if (fromIdx < toIdx) {
      const pad = ' '.repeat(fromIdx * colSpacing + 2);
      const span = Math.max(3, (toIdx - fromIdx) * colSpacing - 2);
      const lineChar = msg.dashed ? '┄' : '─';
      const label = msg.text ? ` ${msg.text} ` : '';
      const bar = label.length < span - 1
        ? `${lineChar}${label}${lineChar.repeat(Math.max(1, span - label.length - 2))}▶`
        : `${arrow} ${msg.text}`;
      out.push(`${pad}${bar}`);
    } else {
      const pad = ' '.repeat(toIdx * colSpacing + 2);
      const span = Math.max(3, (fromIdx - toIdx) * colSpacing - 2);
      const lineChar = msg.dashed ? '┄' : '─';
      const label = msg.text ? ` ${msg.text} ` : '';
      const bar = label.length < span - 1
        ? `◀${lineChar.repeat(Math.max(1, span - label.length - 2))}${label}${lineChar}`
        : `◀${msg.dashed ? '┄┄' : '──'} ${msg.text}`;
      out.push(`${pad}${bar}`);
    }
    out.push(lifelineRow);
  }

  return { kind: 'sequence', lines: out, links };
}

function renderStateDiagram(rawLines: readonly string[], width: number, links: ReadonlyMap<string, string>): MermaidRenderResult | null {
  const transitions: Array<{ readonly from: string; readonly to: string; readonly label?: string | undefined }> = [];
  for (const raw of rawLines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%') || /^direction\b|^click\b/i.test(line)) continue;
    const m = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (!m) continue;
    const from = m[1] === '[*]' ? '● Start' : m[1]!;
    const to = m[2] === '[*]' ? '◉ End' : m[2]!;
    const label = m[3]?.trim();
    transitions.push({ from, to, ...(label ? { label } : {}) });
  }
  if (transitions.length === 0) return null;

  const maxLabel = Math.max(10, Math.min(32, width - 20));
  const out: string[] = [];
  for (const tr of transitions) {
    const left = tr.from.startsWith('●') ? tr.from : `[${tr.from}]`;
    const right = tr.to.startsWith('◉') ? tr.to : `[${tr.to}]`;
    const middle = tr.label
      ? ` ─(${tr.label.slice(0, maxLabel)})─▶ `
      : ' ───▶ ';
    out.push(`${left}${middle}${right}`);
  }
  return { kind: 'state', lines: out, links };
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
  const maxLabelLen = Math.min(24, Math.max(...slices.map((s) => s.label.length)));
  const barWidth = Math.max(10, Math.min(32, width - maxLabelLen - 22));
  const out: string[] = [];
  if (title) out.push(title);
  for (const slice of slices) {
    const pct = (slice.value / total) * 100;
    const filled = Math.max(0, Math.min(barWidth, Math.round((slice.value / total) * barWidth)));
    const bar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);
    const lbl = slice.label.length > maxLabelLen
      ? `${slice.label.slice(0, maxLabelLen - 1)}…`
      : slice.label.padEnd(maxLabelLen);
    out.push(`${lbl}  ${bar}  ${pct.toFixed(1).padStart(5)}% (${slice.value})`);
  }
  return { kind: 'pie', lines: out, links };
}

/**
 * Parse and render a Mermaid diagram source string into Unicode/ASCII terminal lines.
 * Returns `null` when the diagram type is unsupported or cannot be parsed cleanly.
 */
export function renderMermaidAscii(source: string, width: number): MermaidRenderResult | null {
  const nonEmpty = source
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith('%%'));
  if (nonEmpty.length === 0) return null;

  const first = nonEmpty[0]!.trim();
  const links = parseClickDirectives(nonEmpty);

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
 * Returns `null` if the diagram is unsupported so the caller can fall back to `renderCodeBlock`.
 */
export function renderMermaidBlock(codeLines: readonly string[], width: number): Line[] | null {
  const rendered = renderMermaidAscii(codeLines.join('\n'), width);
  if (!rendered) return null;

  const tk = activeTokens();
  const indent = 5;
  const rightGutter = 5;
  const innerWidth = Math.max(10, width - indent - rightGutter);
  const lines: Line[] = [];

  const toLine = (text: string, fg: string, linkUrl?: string): Line => {
    const cells: Line = [];
    for (let i = 0; i < indent; i++) cells.push(createStyledCell(' ', { fg: tk.text }));
    let col = indent;
    for (const ch of text) {
      const w = Math.max(1, getDisplayWidth(ch));
      if (col + w > indent + innerWidth) break;
      cells.push(createStyledCell(ch, { fg, ...(linkUrl ? { linkUrl } : {}) }));
      for (let pad = 1; pad < w; pad++) {
        cells.push(createStyledCell('', { fg, ...(linkUrl ? { linkUrl } : {}) }));
      }
      col += w;
    }
    while (cells.length < width) cells.push(createStyledCell(' ', { fg: tk.text }));
    return cells;
  };

  lines.push(toLine(`mermaid · ${rendered.kind}`, tk.textMuted));
  for (const row of rendered.lines) {
    let matchedLink: string | undefined;
    for (const [nodeId, url] of rendered.links.entries()) {
      if (row.includes(nodeId)) {
        matchedLink = url;
        break;
      }
    }
    const isStructural = /^[┌│└┆▼─┄\s]+$/.test(row);
    lines.push(toLine(row, isStructural ? tk.accent : tk.text, matchedLink));
  }
  if (rendered.links.size > 0) {
    for (const [nodeId, url] of rendered.links.entries()) {
      lines.push(toLine(`↗ ${nodeId}: ${url}`, tk.accent, url));
    }
  }
  return lines;
}
