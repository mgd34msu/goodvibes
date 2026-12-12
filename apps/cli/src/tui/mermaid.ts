import { createEmptyCell, safeTerminalLink, stringToLine, type Line } from './cell-grid.ts';
import { getDisplayWidth, stripAnsi } from './width.ts';

/**
 * Pure TypeScript native terminal ASCII Mermaid diagram renderer (`flowchart`/`graph`,
 * `sequenceDiagram`, `stateDiagram`/`stateDiagram-v2`, `pie`) with OSC 8 click hyperlinks,
 * lifted from `main@0793f5bee:terminal-shell/src/renderer/mermaid.ts`.
 */

export const MIN_MERMAID_WIDTH = 20;

export type MermaidDiagramKind = 'flowchart' | 'sequence' | 'state' | 'pie';

interface FlowchartNode {
  readonly id: string;
  label: string;
  shape: 'rect' | 'round' | 'diamond' | 'subroutine' | 'circle' | 'hex';
  link?: string | undefined;
}

interface FlowchartEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string | undefined;
  readonly dashed: boolean;
}

function parseNodeToken(raw: string): { readonly id: string; readonly label: string; readonly shape: FlowchartNode['shape'] } | null {
  const s = raw.trim();
  if (!s) return null;
  const shapes: ReadonlyArray<{ readonly re: RegExp; readonly shape: FlowchartNode['shape'] }> = [
    { re: /^([A-Za-z0-9_-]+)\[\[(.+)\]\]$/, shape: 'subroutine' },
    { re: /^([A-Za-z0-9_-]+)\(\((.+)\)\)$/, shape: 'circle' },
    { re: /^([A-Za-z0-9_-]+)\{\{(.+)\}\}$/, shape: 'hex' },
    { re: /^([A-Za-z0-9_-]+)\[(.+)\]$/, shape: 'rect' },
    { re: /^([A-Za-z0-9_-]+)\((.+)\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_-]+)\{(.+)\}$/, shape: 'diamond' },
    { re: /^([A-Za-z0-9_-]+)$/, shape: 'rect' },
  ];
  for (const { re, shape } of shapes) {
    const m = re.exec(s);
    if (m) {
      const id = m[1]!;
      const label = (m[2] ?? id).trim().replace(/^["']|["']$/g, '');
      return { id, label: label || id, shape };
    }
  }
  return null;
}

function formatNodeInline(n: FlowchartNode): string {
  switch (n.shape) {
    case 'diamond': return `<${n.label}>`;
    case 'round': return `(${n.label})`;
    case 'circle': return `((${n.label}))`;
    case 'subroutine': return `[[${n.label}]]`;
    case 'hex': return `{{${n.label}}}`;
    default: return `[${n.label}]`;
  }
}

function renderBox(label: string, maxWidth: number): string[] {
  const innerMax = Math.max(4, maxWidth - 4);
  const clipped = label.length > innerMax ? `${label.slice(0, innerMax - 1)}…` : label;
  const w = Math.max(4, getDisplayWidth(clipped));
  const pad = ' '.repeat(Math.max(0, w - getDisplayWidth(clipped)));
  return [
    `┌${'─'.repeat(w + 2)}┐`,
    `│ ${clipped}${pad} │`,
    `└${'─'.repeat(w + 2)}┘`,
  ];
}

function renderFlowchart(rawLines: readonly string[], width: number): { readonly rows: string[]; readonly links: Map<string, string>; readonly nodes: Map<string, FlowchartNode> } | null {
  const header = stripAnsi(rawLines[0] ?? '').trim();
  const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
  const dir = (dirMatch?.[1] ?? 'TD').toUpperCase();
  const isHorizontal = dir === 'LR' || dir === 'RL';

  const nodes = new Map<string, FlowchartNode>();
  const order: string[] = [];
  const edges: FlowchartEdge[] = [];
  const links = new Map<string, string>();

  const ensureNode = (rawTok: string): FlowchartNode | null => {
    const parsed = parseNodeToken(rawTok);
    if (!parsed) return null;
    let existing = nodes.get(parsed.id);
    if (!existing) {
      existing = { id: parsed.id, label: parsed.label, shape: parsed.shape };
      nodes.set(parsed.id, existing);
      order.push(parsed.id);
    } else if (parsed.label !== parsed.id && existing.label === existing.id) {
      existing.label = parsed.label;
      existing.shape = parsed.shape;
    }
    return existing;
  };

  const edgeRe = /^(.+?)\s+(-->|==>|-\.->|\.->|---)\s*(?:\|([^|]+)\|)?\s*(.+)$/;
  const inlineLabelRe = /^(.+?)\s+(?:--|==|-\.)\s+([^->=]+?)\s+(-->|==>|-\.->|\.->)\s*(.+)$/;

  for (const rawLine of rawLines.slice(1)) {
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw || trimmedRaw.startsWith('%%') || trimmedRaw.startsWith('subgraph ') || trimmedRaw === 'end') continue;
    // Parse `click <nodeId> "<url>"` on raw line BEFORE ANSI stripping
    const clickMatch = /^click\s+([A-Za-z0-9_-]+)\s+"([^"]+)"/i.exec(trimmedRaw);
    if (clickMatch) {
      const safe = safeTerminalLink(clickMatch[2]);
      if (safe) links.set(clickMatch[1]!, safe);
      continue;
    }
    const clean = stripAnsi(trimmedRaw).replace(/;$/, '').trim();
    if (!clean) continue;

    const inlineM = inlineLabelRe.exec(clean);
    if (inlineM) {
      const from = ensureNode(inlineM[1]!);
      const to = ensureNode(inlineM[4]!);
      if (from && to) {
        edges.push({ from: from.id, to: to.id, label: inlineM[2]!.trim(), dashed: inlineM[3]!.includes('.') });
      }
      continue;
    }
    const edgeM = edgeRe.exec(clean);
    if (edgeM) {
      const from = ensureNode(edgeM[1]!);
      const to = ensureNode(edgeM[4]!);
      if (from && to) {
        edges.push({ from: from.id, to: to.id, label: edgeM[3]?.trim(), dashed: edgeM[2]!.includes('.') });
      }
      continue;
    }
    ensureNode(clean);
  }

  for (const [id, url] of links.entries()) {
    const n = nodes.get(id);
    if (n) n.link = url;
  }

  if (order.length === 0) return null;

  const rows: string[] = [];
  if (isHorizontal && order.length <= 6 && edges.length > 0) {
    const seq = dir === 'RL' ? [...order].reverse() : order;
    const parts: string[] = [];
    for (let i = 0; i < seq.length; i += 1) {
      const id = seq[i]!;
      const node = nodes.get(id)!;
      parts.push(formatNodeInline(node));
      if (i + 1 < seq.length) {
        const nextId = seq[i + 1]!;
        const edge = edges.find((e) => (e.from === id && e.to === nextId) || (dir === 'RL' && e.from === nextId && e.to === id));
        if (edge) {
          const arrow = edge.dashed ? '┄┄▶' : '──▶';
          parts.push(edge.label ? `─(${edge.label})─▶` : arrow);
        } else {
          parts.push('   ');
        }
      }
    }
    rows.push(parts.join(' '));
    // Also render any non-linear edges cleanly underneath
    for (const e of edges) {
      const fi = seq.indexOf(e.from);
      const ti = seq.indexOf(e.to);
      if (Math.abs(ti - fi) !== 1) {
        rows.push(`  ${nodes.get(e.from)?.label ?? e.from} ${e.dashed ? '┄┄▶' : '──▶'}${e.label ? ` (${e.label})` : ''} ${nodes.get(e.to)?.label ?? e.to}`);
      }
    }
  } else {
    const seq = dir === 'BT' ? [...order].reverse() : order;
    for (let i = 0; i < seq.length; i += 1) {
      const id = seq[i]!;
      const node = nodes.get(id)!;
      rows.push(...renderBox(node.label, width - 4));
      const outgoing = edges.filter((e) => e.from === id);
      if (outgoing.length > 0 && i + 1 < seq.length) {
        const primary = outgoing[0]!;
        rows.push(`   ${primary.dashed ? '┆' : '│'}${primary.label ? ` ${primary.label}` : ''}`);
        rows.push('   ▼');
        for (const extra of outgoing.slice(1)) {
          rows.push(`   └─${extra.dashed ? '┄▶' : '─▶'} ${nodes.get(extra.to)?.label ?? extra.to}${extra.label ? ` (${extra.label})` : ''}`);
        }
      }
    }
  }
  return { rows, links, nodes };
}

function renderSequenceDiagram(rawLines: readonly string[], width: number): string[] | null {
  const participants: string[] = [];
  const labels = new Map<string, string>();
  const messages: Array<{ readonly from: string; readonly to: string; readonly text: string; readonly dashed: boolean }> = [];

  const ensureP = (id: string, display?: string): void => {
    if (!participants.includes(id)) participants.push(id);
    if (display) labels.set(id, display);
    else if (!labels.has(id)) labels.set(id, id);
  };

  for (const raw of rawLines.slice(1)) {
    const line = stripAnsi(raw).trim();
    if (!line || line.startsWith('%%')) continue;
    const partM = /^(?:participant|actor)\s+([A-Za-z0-9_-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (partM) {
      ensureP(partM[1]!, partM[2]?.trim());
      continue;
    }
    const msgM = /^([A-Za-z0-9_-]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (msgM) {
      ensureP(msgM[1]!);
      ensureP(msgM[3]!);
      messages.push({
        from: msgM[1]!,
        to: msgM[3]!,
        dashed: msgM[2]!.startsWith('--'),
        text: msgM[4]!.trim(),
      });
    }
  }
  if (participants.length === 0) return null;

  const colSpacing = Math.max(12, Math.min(24, Math.floor((width - 6) / Math.max(1, participants.length))));
  const colCenter = (idx: number): number => idx * colSpacing + Math.floor(colSpacing / 2);

  const totalW = Math.min(width - 4, participants.length * colSpacing);
  const placeOnLine = (base: string[], col: number, text: string): void => {
    for (let i = 0; i < text.length && col + i < base.length; i += 1) {
      if (col + i >= 0) base[col + i] = text[i]!;
    }
  };

  const makeLifeline = (): string[] => {
    const arr = new Array<string>(Math.max(totalW, 10)).fill(' ');
    for (let i = 0; i < participants.length; i += 1) {
      const c = colCenter(i);
      if (c < arr.length) arr[c] = '│';
    }
    return arr;
  };

  const rows: string[] = [];
  const headerArr = new Array<string>(Math.max(totalW, 10)).fill(' ');
  for (let i = 0; i < participants.length; i += 1) {
    const name = `[${labels.get(participants[i]!) ?? participants[i]!}]`;
    const start = Math.max(0, colCenter(i) - Math.floor(name.length / 2));
    placeOnLine(headerArr, start, name);
  }
  rows.push(headerArr.join('').trimEnd());
  rows.push(makeLifeline().join('').trimEnd());

  for (const m of messages) {
    const fi = participants.indexOf(m.from);
    const ti = participants.indexOf(m.to);
    const leftIdx = Math.min(fi, ti);
    const rightIdx = Math.max(fi, ti);
    const lx = colCenter(leftIdx);
    const rx = colCenter(rightIdx);

    if (m.text) {
      const lblLine = makeLifeline();
      const start = Math.min(lblLine.length - m.text.length, Math.max(0, lx + 2));
      placeOnLine(lblLine, start, m.text.slice(0, Math.max(4, rx - lx - 1)));
      rows.push(lblLine.join('').trimEnd());
    }
    const arrowLine = makeLifeline();
    const fill = m.dashed ? '┄' : '─';
    if (fi === ti) {
      placeOnLine(arrowLine, lx, '├─┐ (self)');
    } else if (fi < ti) {
      for (let x = lx + 1; x < rx && x < arrowLine.length; x += 1) arrowLine[x] = fill;
      if (rx - 1 >= 0 && rx - 1 < arrowLine.length) arrowLine[rx - 1] = '▶';
    } else {
      for (let x = lx + 1; x < rx && x < arrowLine.length; x += 1) arrowLine[x] = fill;
      if (lx + 1 < arrowLine.length) arrowLine[lx + 1] = '◀';
    }
    rows.push(arrowLine.join('').trimEnd());
  }
  return rows;
}

function renderStateDiagram(rawLines: readonly string[], width: number): string[] | null {
  const states: string[] = [];
  const transitions: Array<{ readonly from: string; readonly to: string; readonly label?: string | undefined }> = [];
  const ensureS = (s: string): void => {
    if (!states.includes(s)) states.push(s);
  };
  for (const raw of rawLines.slice(1)) {
    const line = stripAnsi(raw).trim();
    if (!line || line.startsWith('%%') || line.startsWith('note ')) continue;
    const m = /^(\[\*\]|[A-Za-z0-9_-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (m) {
      ensureS(m[1]!);
      ensureS(m[2]!);
      transitions.push({ from: m[1]!, to: m[2]!, label: m[3]?.trim() });
    }
  }
  if (transitions.length === 0) return null;
  const rows: string[] = [];
  const fmt = (s: string): string => (s === '[*]' ? '◉' : `[${s}]`);
  for (const t of transitions) {
    const line = `${fmt(t.from)} ──${t.label ? `(${t.label})──` : ''}▶ ${fmt(t.to)}`;
    rows.push(line.slice(0, Math.max(10, width - 4)));
  }
  return rows;
}

function renderPieChart(rawLines: readonly string[], width: number): string[] | null {
  let title = '';
  const slices: Array<{ readonly label: string; readonly value: number }> = [];
  for (const raw of rawLines.slice(1)) {
    const line = stripAnsi(raw).trim();
    if (!line || line.startsWith('%%')) continue;
    if (line.toLowerCase().startsWith('title ')) {
      title = line.slice(6).trim();
      continue;
    }
    const m = /^"([^"]+)"\s*:\s*(\d+(?:\.\d+)?)$/.exec(line);
    if (m) {
      const val = Number.parseFloat(m[2]!);
      if (Number.isFinite(val) && val >= 0) slices.push({ label: m[1]!, value: val });
    }
  }
  if (slices.length === 0) return null;
  const total = slices.reduce((a, b) => a + b.value, 0);
  if (total <= 0) return null;

  const maxLabel = Math.min(24, Math.max(...slices.map((s) => s.label.length)));
  const barWidth = Math.max(10, Math.min(30, width - maxLabel - 20));
  const rows: string[] = [];
  if (title) rows.push(title);
  for (const s of slices) {
    const pct = (s.value / total) * 100;
    const filled = Math.round((pct / 100) * barWidth);
    const bar = `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, barWidth - filled))}`;
    const lbl = s.label.slice(0, maxLabel).padEnd(maxLabel, ' ');
    rows.push(`${lbl}  ${bar}  ${pct.toFixed(1).padStart(5, ' ')}% (${s.value})`);
  }
  return rows;
}

export function detectMermaidKind(codeLines: readonly string[]): MermaidDiagramKind | null {
  const first = stripAnsi(codeLines[0] ?? '').trim().toLowerCase();
  if (first.startsWith('flowchart') || first.startsWith('graph')) return 'flowchart';
  if (first.startsWith('sequencediagram')) return 'sequence';
  if (first.startsWith('statediagram')) return 'state';
  if (first.startsWith('pie')) return 'pie';
  return null;
}

/**
 * Render a Mermaid code block into typed 2D `Line[]` (`Cell[]`) with OSC 8 hyperlinks for `click` nodes.
 * Returns `null` when width < 20 or diagram type is unsupported (caller falls back to code block).
 */
export function renderMermaidBlock(codeLines: readonly string[], width: number): Line[] | null {
  if (width < MIN_MERMAID_WIDTH || codeLines.length === 0) return null;
  const kind = detectMermaidKind(codeLines);
  if (!kind) return null;

  let bodyRows: string[] | null = null;
  let links = new Map<string, string>();
  let nodes = new Map<string, FlowchartNode>();

  if (kind === 'flowchart') {
    const fc = renderFlowchart(codeLines, width);
    if (!fc) return null;
    bodyRows = fc.rows;
    links = fc.links;
    nodes = fc.nodes;
  } else if (kind === 'sequence') {
    bodyRows = renderSequenceDiagram(codeLines, width);
  } else if (kind === 'state') {
    bodyRows = renderStateDiagram(codeLines, width);
  } else if (kind === 'pie') {
    bodyRows = renderPieChart(codeLines, width);
  }
  if (!bodyRows || bodyRows.length === 0) return null;

  const out: Line[] = [];
  out.push(stringToLine(`\x1b[38;5;44mmermaid · ${kind}\x1b[0m`, { width, chrome: true }));
  for (const row of bodyRows) {
    // Attach OSC 8 link if row contains a linked node label
    let rowLink: string | undefined;
    for (const node of nodes.values()) {
      if (node.link && row.includes(node.label)) {
        rowLink = node.link;
        break;
      }
    }
    const line = stringToLine(`  ${row}`, { width, verbatim: true });
    if (rowLink) {
      for (const c of line) {
        if (c.char !== ' ') c.link = rowLink;
      }
    }
    out.push(line);
  }
  for (const [id, url] of links.entries()) {
    const footerLine = stringToLine(`  \x1b[38;5;44m↗ ${id}: ${url}\x1b[0m`, { width });
    for (const c of footerLine) {
      if (c.char !== ' ') c.link = url;
    }
    out.push(footerLine);
  }
  if (out.length === 0) {
    out.push([createEmptyCell()]);
  }
  return out;
}
