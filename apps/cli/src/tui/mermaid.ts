import { appendZeroWidthCluster, createEmptyCell, safeTerminalLink, sanitizeCellChar, stringToLine, type Line } from './cell-grid.ts';
import { getDisplayWidth, graphemeDisplayWidth, segmentGraphemes, stripAnsi, truncateDisplay } from './width.ts';

/**
 * Pure TypeScript native terminal ASCII Mermaid diagram renderer (`flowchart`/`graph`,
 * `sequenceDiagram`, `stateDiagram`/`stateDiagram-v2`, `pie`) with per-span OSC 8 click hyperlinks,
 * O(N) chained-edge parsing, and full wide-glyph (CJK/emoji) alignment,
 * lifted from `main@0793f5bee:terminal-shell/src/renderer/mermaid.ts`.
 */

export const MIN_MERMAID_WIDTH = 20;

export type MermaidDiagramKind = 'flowchart' | 'sequence' | 'state' | 'pie';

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

function stripTrailingSemicolons(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 59) {
    end -= 1;
  }
  return value.slice(0, end);
}

function parseNodeToken(raw: string): { readonly id: string; readonly label: string; readonly shape: FlowchartNode['shape'] } | null {
  const s = stripTrailingSemicolons(raw.trim()).trim();
  if (!s) return null;
  const shapes: ReadonlyArray<{ readonly re: RegExp; readonly shape: FlowchartNode['shape'] }> = [
    { re: /^([A-Za-z0-9_.-]+)\s*\[\[(.+)\]\]$/, shape: 'subroutine' },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\((.+)\)\)$/, shape: 'circle' },
    { re: /^([A-Za-z0-9_.-]+)\s*\{\{(.+)\}\}$/, shape: 'hex' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/, shape: 'rect' },
    { re: /^([A-Za-z0-9_.-]+)\s*\((.+)\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_.-]+)\s*\{(.+)\}$/, shape: 'diamond' },
    { re: /^([A-Za-z0-9_.-]+)$/, shape: 'rect' },
  ];
  for (const { re, shape } of shapes) {
    const m = re.exec(s);
    if (m) {
      const id = m[1]!;
      const rawLabel = (m[2] ?? id).trim();
      const label =
        (rawLabel.startsWith('"') && rawLabel.endsWith('"'))
        || (rawLabel.startsWith("'") && rawLabel.endsWith("'"))
          ? rawLabel.slice(1, -1).trim()
          : rawLabel;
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
  const clipped = getDisplayWidth(label) > innerMax ? truncateDisplay(label, innerMax) : label;
  const clippedW = getDisplayWidth(clipped);
  const w = Math.max(4, clippedW);
  const pad = ' '.repeat(Math.max(0, w - clippedW));
  return [
    `┌${'─'.repeat(w + 2)}┐`,
    `│ ${clipped}${pad} │`,
    `└${'─'.repeat(w + 2)}┘`,
  ];
}

interface ParsedArrowHit {
  readonly start: number;
  readonly end: number;
  readonly label?: string | undefined;
  readonly dashed: boolean;
}

/**
 * Strictly O(N) left-to-right flowchart arrow scanner that handles:
 * - Chained edges (`A[Start] --> B[Mid] --> C[End]`)
 * - Unspaced arrows (`A-->B`, `A[Start]-->B[End]`)
 * - Pipe labels (`A -->|yes| B`, `A -.->|no| B`)
 * - Inline labels (`A -- yes --> B`, `A == fast ==> B`, `A -. opt .-> B`)
 * - Bracket/quote nesting so arrows inside node labels (`A["a --> b"] --> B`) never split early.
 */
class LineTokenScanner {
  private nextCloserPos: Record<'-->' | '==>' | '.->', number> = {
    '-->': -2,
    '==>': -2,
    '.->': -2,
  };

  constructor(private readonly line: string) {}

  private findCloserFrom(closer: '-->' | '==>' | '.->', from: number): number {
    const cached = this.nextCloserPos[closer];
    if (cached === -1) return -1;
    if (cached >= from) return cached;
    const next = this.line.indexOf(closer, from);
    this.nextCloserPos[closer] = next;
    return next;
  }

  findNextArrow(from: number): ParsedArrowHit | null {
    const s = this.line;
    const len = s.length;
    let square = 0;
    let paren = 0;
    let brace = 0;
    let quote: '"' | "'" | null = null;

    for (let i = from; i < len; i += 1) {
      const ch = s[i]!;
      if (quote) {
        if (ch === '\\' && i + 1 < len) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '[') { square += 1; continue; }
      if (ch === ']' && square > 0) { square -= 1; continue; }
      if (ch === '(') { paren += 1; continue; }
      if (ch === ')' && paren > 0) { paren -= 1; continue; }
      if (ch === '{') { brace += 1; continue; }
      if (ch === '}' && brace > 0) { brace -= 1; continue; }
      if (square > 0 || paren > 0 || brace > 0) continue;

      // 1. Direct arrows: -.->, -->, ==>, .->, ---
      let arrowLen = 0;
      let dashed = false;
      if (s.startsWith('-.->', i)) { arrowLen = 4; dashed = true; }
      else if (s.startsWith('-->', i)) { arrowLen = 3; dashed = false; }
      else if (s.startsWith('==>', i)) { arrowLen = 3; dashed = false; }
      else if (s.startsWith('.->', i)) { arrowLen = 3; dashed = true; }
      else if (s.startsWith('---', i)) { arrowLen = 3; dashed = false; }

      if (arrowLen > 0) {
        let end = i + arrowLen;
        let label: string | undefined;
        // Optional pipe label: -->|yes|
        let wsEnd = end;
        while (wsEnd < len && s[wsEnd] === ' ') wsEnd += 1;
        if (wsEnd < len && s[wsEnd] === '|') {
          const closePipe = s.indexOf('|', wsEnd + 1);
          if (closePipe !== -1) {
            label = s.slice(wsEnd + 1, closePipe).trim() || undefined;
            end = closePipe + 1;
          }
        }
        return { start: i, end, ...(label ? { label } : {}), dashed };
      }

      // 2. Inline labeled arrows: ` -- label --> `, ` == label ==> `, ` -. label .-> `
      if (
        (s.startsWith('-- ', i) || s.startsWith('== ', i) || s.startsWith('-. ', i))
        && (i === from || /[\s\]\)\}"']/.test(s[i - 1]!))
      ) {
        const isDashed = s.startsWith('-. ', i);
        const isThick = s.startsWith('== ', i);
        const closer: '-->' | '==>' | '.->' = isDashed ? '.->' : isThick ? '==>' : '-->';
        const closeIdx = this.findCloserFrom(closer, i + 3);
        if (closeIdx !== -1) {
          // Verify in O(1) amortized time using cached closer positions that no other arrow
          // closer intervenes before `closeIdx`, eliminating quadratic slicing/scanning.
          const other1: '-->' | '==>' | '.->' = closer === '-->' ? '==>' : '-->';
          const other2: '-->' | '==>' | '.->' = closer === '.->' ? '==>' : '.->';
          const o1Idx = this.findCloserFrom(other1, i + 3);
          const o2Idx = this.findCloserFrom(other2, i + 3);
          const hasInterveningArrow =
            (o1Idx !== -1 && o1Idx < closeIdx)
            || (o2Idx !== -1 && o2Idx < closeIdx);
          if (!hasInterveningArrow) {
            const label = s.slice(i + 3, closeIdx).trim();
            if (label.length > 0) {
              return { start: i, end: closeIdx + closer.length, label, dashed: isDashed };
            }
          }
        }
      }
    }
    return null;
  }
}

function parseFlowchartChain(line: string): {
  readonly tokens: string[];
  readonly arrows: Array<{ readonly label?: string | undefined; readonly dashed: boolean }>;
} {
  const scanner = new LineTokenScanner(line);
  const tokens: string[] = [];
  const arrows: Array<{ readonly label?: string | undefined; readonly dashed: boolean }> = [];
  let cursor = 0;

  while (cursor <= line.length) {
    const hit = scanner.findNextArrow(cursor);
    if (!hit) {
      const tail = line.slice(cursor).trim();
      if (tail) tokens.push(tail);
      break;
    }
    const left = line.slice(cursor, hit.start).trim();
    if (!left) break;
    tokens.push(left);
    arrows.push({ ...(hit.label ? { label: hit.label } : {}), dashed: hit.dashed });
    cursor = hit.end;
  }

  return { tokens, arrows };
}

function renderFlowchart(
  rawLines: readonly string[],
  width: number,
): { readonly rows: MermaidRenderedRow[]; readonly links: Map<string, string> } | null {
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

  for (const rawLine of rawLines.slice(1)) {
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw || trimmedRaw.startsWith('%%') || trimmedRaw.startsWith('subgraph ') || trimmedRaw === 'end') continue;
    // Parse `click <nodeId> "<url>"` on raw line BEFORE ANSI stripping
    const clickMatch = /^click\s+([A-Za-z0-9_.-]+)\s+"([^"]+)"/i.exec(trimmedRaw);
    if (clickMatch) {
      const safe = safeTerminalLink(clickMatch[2]);
      if (safe) links.set(clickMatch[1]!, safe);
      continue;
    }
    const clean = stripTrailingSemicolons(stripAnsi(trimmedRaw).trim()).trim();
    if (!clean) continue;

    const chain = parseFlowchartChain(clean);
    if (chain.arrows.length > 0 && chain.tokens.length >= chain.arrows.length + 1) {
      const resolvedNodes: Array<FlowchartNode | null> = chain.tokens.map((tok) => ensureNode(tok));
      for (let i = 0; i < chain.arrows.length; i += 1) {
        const fromNode = resolvedNodes[i];
        const toNode = resolvedNodes[i + 1];
        const arrow = chain.arrows[i]!;
        if (fromNode && toNode) {
          edges.push({
            from: fromNode.id,
            to: toNode.id,
            ...(arrow.label ? { label: arrow.label } : {}),
            dashed: arrow.dashed,
          });
        }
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

  const rows: MermaidRenderedRow[] = [];
  const renderedEdges = new Set<FlowchartEdge>();
  const outgoingByFrom = new Map<string, FlowchartEdge[]>();
  const incomingByTo = new Map<string, FlowchartEdge[]>();
  for (const e of edges) {
    let outList = outgoingByFrom.get(e.from);
    if (!outList) {
      outList = [];
      outgoingByFrom.set(e.from, outList);
    }
    outList.push(e);
    let inList = incomingByTo.get(e.to);
    if (!inList) {
      inList = [];
      incomingByTo.set(e.to, inList);
    }
    inList.push(e);
  }
  const pushEdgeRow = (e: FlowchartEdge): void => {
    const fromNode = nodes.get(e.from);
    const toNode = nodes.get(e.to);
    const eSpans: MermaidTextSpan[] = [
      { text: '  ' },
      { text: fromNode?.label ?? e.from, ...(fromNode?.link ? { linkUrl: fromNode.link } : {}) },
      { text: ` ${e.dashed ? '┄┄▶' : '──▶'}${e.label ? ` (${e.label})` : ''} ` },
      { text: toNode?.label ?? e.to, ...(toNode?.link ? { linkUrl: toNode.link } : {}) },
    ];
    rows.push({ text: eSpans.map((s) => s.text).join(''), spans: eSpans });
  };

  if (isHorizontal && order.length <= 6 && edges.length > 0) {
    const seq = dir === 'RL' ? [...order].reverse() : order;
    const spans: MermaidTextSpan[] = [];
    for (let i = 0; i < seq.length; i += 1) {
      const id = seq[i]!;
      const node = nodes.get(id)!;
      if (i > 0) spans.push({ text: ' ' });
      spans.push({ text: formatNodeInline(node), ...(node.link ? { linkUrl: node.link } : {}) });
      if (i + 1 < seq.length) {
        const nextId = seq[i + 1]!;
        const forwardEdge = (outgoingByFrom.get(id) ?? []).find((e) => !renderedEdges.has(e) && e.to === nextId);
        const reverseEdge = !forwardEdge
          ? (outgoingByFrom.get(nextId) ?? []).find((e) => !renderedEdges.has(e) && e.to === id)
          : undefined;
        const edge = forwardEdge ?? reverseEdge;
        if (edge) {
          renderedEdges.add(edge);
          if (reverseEdge && !forwardEdge) {
            const arrow = edge.dashed ? '◀┄┄' : '◀──';
            spans.push({ text: ` ${edge.label ? `◀─(${edge.label})─` : arrow}` });
          } else {
            const arrow = edge.dashed ? '┄┄▶' : '──▶';
            spans.push({ text: ` ${edge.label ? `─(${edge.label})─▶` : arrow}` });
          }
        } else {
          spans.push({ text: '    ' });
        }
      }
    }
    rows.push({ text: spans.map((s) => s.text).join(''), spans });
    // Render ALL remaining unrendered edges (non-linear, bidirectional adjacent, parallel) cleanly underneath
    for (const e of edges) {
      if (renderedEdges.has(e)) continue;
      renderedEdges.add(e);
      pushEdgeRow(e);
    }
  } else {
    const seq = dir === 'BT' ? [...order].reverse() : order;
    for (let i = 0; i < seq.length; i += 1) {
      const id = seq[i]!;
      const node = nodes.get(id)!;
      for (const boxLine of renderBox(node.label, width - 4)) {
        rows.push({ text: boxLine, ...(node.link ? { linkUrl: node.link } : {}) });
      }
      if (dir === 'BT') {
        const nextId = seq[i + 1];
        const incoming = (incomingByTo.get(id) ?? []).filter((e) => !renderedEdges.has(e));
        if (incoming.length > 0 && nextId !== undefined) {
          const directIdx = incoming.findIndex((e) => e.from === nextId);
          const primary = directIdx >= 0 ? incoming[directIdx]! : incoming[0]!;
          const extras = incoming.filter((e) => e !== primary);
          renderedEdges.add(primary);
          rows.push({ text: '   ▲' });
          rows.push({ text: `   ${primary.dashed ? '┆' : '│'}${primary.label ? ` ${primary.label}` : ''}` });
          for (const extra of extras) {
            renderedEdges.add(extra);
            const source = nodes.get(extra.from);
            const eSpans: MermaidTextSpan[] = [
              { text: `   └─${extra.dashed ? '┄◀' : '─◀'} ` },
              { text: source?.label ?? extra.from, ...(source?.link ? { linkUrl: source.link } : {}) },
              ...(extra.label ? [{ text: ` (${extra.label})` }] : []),
            ];
            rows.push({ text: eSpans.map((s) => s.text).join(''), spans: eSpans });
          }
        }
      } else {
        const outgoing = (outgoingByFrom.get(id) ?? []).filter((e) => !renderedEdges.has(e));
        if (outgoing.length > 0 && i + 1 < seq.length) {
          const nextId = seq[i + 1]!;
          const directIdx = outgoing.findIndex((e) => e.to === nextId);
          const primary = directIdx >= 0 ? outgoing[directIdx]! : outgoing[0]!;
          const extras = outgoing.filter((e) => e !== primary);
          renderedEdges.add(primary);
          rows.push({ text: `   ${primary.dashed ? '┆' : '│'}${primary.label ? ` ${primary.label}` : ''}` });
          rows.push({ text: '   ▼' });
          for (const extra of extras) {
            renderedEdges.add(extra);
            const target = nodes.get(extra.to);
            const eSpans: MermaidTextSpan[] = [
              { text: `   └─${extra.dashed ? '┄▶' : '─▶'} ` },
              { text: target?.label ?? extra.to, ...(target?.link ? { linkUrl: target.link } : {}) },
              ...(extra.label ? [{ text: ` (${extra.label})` }] : []),
            ];
            rows.push({ text: eSpans.map((s) => s.text).join(''), spans: eSpans });
          }
        }
      }
    }
    // Emit any remaining unrendered edges (e.g., back-edges from the final node in TD/BT) cleanly underneath
    for (const e of edges) {
      if (renderedEdges.has(e)) continue;
      renderedEdges.add(e);
      pushEdgeRow(e);
    }
  }
  return { rows, links };
}

/** Place display-width-aware text into a column-indexed character array (wide glyphs occupy 2 slots: [cluster, '']). */
export function placeDisplayText(base: string[], startCol: number, text: string): void {
  let col = startCol;
  for (const cluster of segmentGraphemes(text)) {
    const rawW = graphemeDisplayWidth(cluster);
    if (rawW === 0) {
      if (/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(cluster)) {
        continue;
      }
      // Attach combining mark / VS16 / ZWJ to preceding placed glyph (bounded length & O(1))
      const attachCol = col - 1;
      if (attachCol >= 0 && attachCol < base.length) {
        const isContinuation = base[attachCol] === '' && attachCol > 0;
        const leadCol = isContinuation ? attachCol - 1 : attachCol;
        const prev = base[leadCol];
        if (prev && prev !== '') {
          const attached = appendZeroWidthCluster(prev, cluster, isContinuation);
          if (attached.widened) {
            if (col < base.length) {
              if (base[col] !== undefined && getDisplayWidth(base[col]!) > 1 && col + 1 < base.length && base[col + 1] === '') {
                base[col + 1] = ' ';
              }
              base[leadCol] = attached.char;
              base[col] = '';
              col += 1;
            }
          } else {
            base[leadCol] = attached.char;
          }
        }
      }
      continue;
    }
    const safeCh = sanitizeCellChar(cluster);
    const w = Math.max(1, graphemeDisplayWidth(safeCh));
    if (col + w > base.length) break;
    if (col >= 0) {
      // Repair any pre-existing wide glyph overwritten at col (either its continuation cell or its lead cell)
      if (base[col] === '' && col > 0) base[col - 1] = ' ';
      if (w === 1 && col + 1 < base.length && base[col + 1] === '') {
        base[col + 1] = ' ';
      }
      if (w === 2 && col + 1 < base.length && base[col + 1] !== undefined && getDisplayWidth(base[col + 1]!) > 1 && col + 2 < base.length && base[col + 2] === '') {
        base[col + 2] = ' ';
      }
      base[col] = safeCh;
      if (w === 2 && col + 1 < base.length) {
        base[col + 1] = '';
      }
    }
    col += w;
  }
}

function renderSequenceDiagram(rawLines: readonly string[], width: number): MermaidRenderedRow[] | null {
  const participants: string[] = [];
  const participantIndex = new Map<string, number>();
  const labels = new Map<string, string>();
  const messages: Array<{ readonly from: string; readonly to: string; readonly text: string; readonly dashed: boolean }> = [];

  const ensureP = (id: string, display?: string): void => {
    if (!participantIndex.has(id)) {
      participantIndex.set(id, participants.length);
      participants.push(id);
    }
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
    const msgM = /^([A-Za-z0-9_-]+?)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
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
  const totalW = Math.max(10, Math.min(width - 4, participants.length * colSpacing));

  const makeLifeline = (): string[] => {
    const arr = new Array<string>(totalW).fill(' ');
    for (let i = 0; i < participants.length; i += 1) {
      const c = colCenter(i);
      if (c < arr.length) arr[c] = '│';
    }
    return arr;
  };

  const rows: MermaidRenderedRow[] = [];
  const headerArr = new Array<string>(totalW).fill(' ');
  for (let i = 0; i < participants.length; i += 1) {
    const rawName = labels.get(participants[i]!) ?? participants[i]!;
    const clippedName = truncateDisplay(rawName, Math.max(4, colSpacing - 3));
    const badge = `[${clippedName}]`;
    const badgeW = getDisplayWidth(badge);
    const start = Math.max(0, Math.min(totalW - badgeW, colCenter(i) - Math.floor(badgeW / 2)));
    placeDisplayText(headerArr, start, badge);
  }
  rows.push({ text: headerArr.join('').trimEnd() });
  rows.push({ text: makeLifeline().join('').trimEnd() });

  for (const m of messages) {
    const fi = participantIndex.get(m.from) ?? 0;
    const ti = participantIndex.get(m.to) ?? 0;
    const leftIdx = Math.min(fi, ti);
    const rightIdx = Math.max(fi, ti);
    const lx = colCenter(leftIdx);
    const rx = colCenter(rightIdx);

    if (m.text) {
      const lblLine = makeLifeline();
      const maxLblW = Math.max(4, rx - lx - 1);
      const clipped = getDisplayWidth(m.text) > maxLblW ? truncateDisplay(m.text, maxLblW) : m.text;
      const clippedW = getDisplayWidth(clipped);
      const start = Math.min(Math.max(0, lblLine.length - clippedW), Math.max(0, lx + 2));
      placeDisplayText(lblLine, start, clipped);
      rows.push({ text: lblLine.join('').trimEnd() });
    }
    const arrowLine = makeLifeline();
    const fill = m.dashed ? '┄' : '─';
    if (fi === ti) {
      placeDisplayText(arrowLine, lx, '├─┐ (self)');
    } else if (fi < ti) {
      for (let x = lx + 1; x < rx && x < arrowLine.length; x += 1) arrowLine[x] = fill;
      if (rx - 1 >= 0 && rx - 1 < arrowLine.length) arrowLine[rx - 1] = '▶';
    } else {
      for (let x = lx + 1; x < rx && x < arrowLine.length; x += 1) arrowLine[x] = fill;
      if (lx + 1 < arrowLine.length) arrowLine[lx + 1] = '◀';
    }
    rows.push({ text: arrowLine.join('').trimEnd() });
  }
  return rows;
}

function renderStateDiagram(rawLines: readonly string[], width: number): MermaidRenderedRow[] | null {
  const transitions: Array<{ readonly from: string; readonly to: string; readonly label?: string | undefined }> = [];
  for (const raw of rawLines.slice(1)) {
    const line = stripAnsi(raw).trim();
    if (!line || line.startsWith('%%') || line.startsWith('note ')) continue;
    const m = /^(\[\*\]|[A-Za-z0-9_-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (m) {
      transitions.push({ from: m[1]!, to: m[2]!, label: m[3]?.trim() });
    }
  }
  if (transitions.length === 0) return null;
  const rows: MermaidRenderedRow[] = [];
  const fmt = (s: string): string => (s === '[*]' ? '◉' : `[${s}]`);
  const maxRowW = Math.max(10, width - 4);
  for (const t of transitions) {
    const line = `${fmt(t.from)} ──${t.label ? `(${t.label})──` : ''}▶ ${fmt(t.to)}`;
    rows.push({ text: getDisplayWidth(line) > maxRowW ? truncateDisplay(line, maxRowW) : line });
  }
  return rows;
}

function renderPieChart(rawLines: readonly string[], width: number): MermaidRenderedRow[] | null {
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

  let widestLabel = 0;
  for (const s of slices) {
    const w = getDisplayWidth(s.label);
    if (w > widestLabel) widestLabel = w;
  }
  const maxLabel = Math.min(24, widestLabel);
  const barWidth = Math.max(10, Math.min(30, width - maxLabel - 20));
  const rows: MermaidRenderedRow[] = [];
  if (title) rows.push({ text: truncateDisplay(title, Math.max(10, width - 4)) });
  for (const s of slices) {
    const pct = (s.value / total) * 100;
    const filled = Math.round((pct / 100) * barWidth);
    const bar = `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, barWidth - filled))}`;
    const clippedLbl = getDisplayWidth(s.label) > maxLabel ? truncateDisplay(s.label, maxLabel) : s.label;
    const lblPad = ' '.repeat(Math.max(0, maxLabel - getDisplayWidth(clippedLbl)));
    rows.push({ text: `${clippedLbl}${lblPad}  ${bar}  ${pct.toFixed(1).padStart(5, ' ')}% (${s.value})` });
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

function renderedRowToCellLine(row: MermaidRenderedRow, width: number): Line {
  if (row.spans && row.spans.length > 0) {
    const cells: Line = stringToLine('  ', { verbatim: true });
    for (const span of row.spans) {
      const remaining = Math.max(0, width - cells.length);
      if (remaining === 0) break;
      const rawSpanCells = stringToLine(span.text, { verbatim: true });
      const spanCells = rawSpanCells.length > remaining ? rawSpanCells.slice(0, remaining) : rawSpanCells;
      if (rawSpanCells.length > remaining && spanCells.length > 0) {
        const lastCell = spanCells[spanCells.length - 1]!;
        if (lastCell.char !== '' && getDisplayWidth(lastCell.char) > 1) {
          spanCells[spanCells.length - 1] = { ...lastCell, char: ' ' };
        }
      }
      if (span.linkUrl) {
        for (const c of spanCells) {
          if (c.char !== ' ') c.link = span.linkUrl;
        }
      }
      cells.push(...spanCells);
    }
    while (cells.length < width) cells.push(createEmptyCell());
    if (cells.length > width) cells.length = width;
    if (cells[0]) cells[0].verbatim = true;
    return cells;
  }

  const line = stringToLine(`  ${row.text}`, { width, verbatim: true });
  if (row.linkUrl) {
    for (const c of line) {
      if (c.char !== ' ') c.link = row.linkUrl;
    }
  }
  return line;
}

/**
 * Render a Mermaid code block into typed 2D `Line[]` (`Cell[]`) with per-span OSC 8 hyperlinks for `click` nodes.
 * Returns `null` when width < 20 or diagram type is unsupported (caller falls back to code block).
 */
export function renderMermaidBlock(codeLines: readonly string[], width: number): Line[] | null {
  if (width < MIN_MERMAID_WIDTH || codeLines.length === 0) return null;
  const kind = detectMermaidKind(codeLines);
  if (!kind) return null;

  let bodyRows: MermaidRenderedRow[] | null = null;
  let links = new Map<string, string>();

  if (kind === 'flowchart') {
    const fc = renderFlowchart(codeLines, width);
    if (!fc) return null;
    bodyRows = fc.rows;
    links = fc.links;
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
    out.push(renderedRowToCellLine(row, width));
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
