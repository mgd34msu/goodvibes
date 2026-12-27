import { safeTerminalLink } from './cell-grid.ts';
import { box, framed, inOneLine, labelText, linked, wrapped } from './diagram-text.ts';
import { getDisplayWidth } from './width.ts';

/**
 * Flowcharts of Mermaid as rows of text. A box stands below the other; an arrow between two boxes is one the chart has,
 * and every other one is named beside the box it begins at.
 */

type Shape = 'rect' | 'round' | 'diamond' | 'subroutine' | 'circle' | 'hex';

interface Node {
  readonly id: string;
  label: string;
  shape: Shape;
  url?: string | undefined;
}

type End = '' | '>' | 'o' | 'x';

interface Edge {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly line: 'solid' | 'dotted' | 'thick';
  readonly head: End;
  readonly tail: End;
}

interface Group {
  readonly id: string;
  readonly title: string;
  /** Nodes by their names, and groups in this one. */
  readonly items: (string | Group)[];
}

const ACROSS = { solid: '─', dotted: '┄', thick: '═' } as const;
const DOWN = { solid: '│', dotted: '┆', thick: '┃' } as const;

/** More of them come from `A & B --> C & D` with long lists. */
const MOST_EDGES = 5_000;

/** So many boxes at most stand beside each other. */
const MOST_IN_A_ROW = 6;

const SHAPES: readonly (readonly [open: string, close: readonly string[], shape: Shape])[] = [
  ['(((', [')))'], 'circle'],
  ['((', ['))'], 'circle'],
  ['([', ['])'], 'round'],
  ['[[', [']]'], 'subroutine'],
  ['[(', [')]'], 'rect'],
  ['[/', ['/]', '\\]'], 'rect'],
  ['[\\', ['\\]', '/]'], 'rect'],
  ['{{', ['}}'], 'hex'],
  ['[', [']'], 'rect'],
  ['(', [')'], 'round'],
  ['{', ['}'], 'diamond'],
  ['>', [']'], 'rect'],
];

/** Names of shapes in `A@{ shape: … }` that are drawn differently from a box. */
const NAMED_SHAPES: Readonly<Record<string, Shape>> = {
  diam: 'diamond', decision: 'diamond', diamond: 'diamond', question: 'diamond',
  rounded: 'round', event: 'round', stadium: 'round', pill: 'round', terminal: 'round',
  circle: 'circle', circ: 'circle', 'dbl-circ': 'circle', hex: 'hex', hexagon: 'hex', prepare: 'hex', subproc: 'subroutine', subroutine: 'subroutine',
};

/** Signs of a link end a name, and so does everything that begins a shape. */
const NAME_RE = /(?:[^\s[\](){}<>|;@":&\-=~]|-(?![->.])|=(?!=)|~(?!~))+/y;
const LINK_RE = /(?:[<xo](?=--|==|-\.))?(?:--+[->xo]|==+[=>xo]|-\.+-[>xo]?|~~~+)/y;
const LINK_WITH_TEXT_RE = /(?:[<xo](?=--|==|-\.))?(--|==|-\.)/y;
const LINK_ENDS: Readonly<Record<string, RegExp>> = { '--': /\s*--+[->xo]/g, '==': /\s*==+[=>xo]/g, '-.': /\s*\.+-[>xo]?/g };
const BLANKS_RE = /\s*/y;

/** Says only how something looks. */
const LOOKS_RE = /^(?:style|classDef|class|linkStyle|direction|accTitle|accDescr)(?=[\s:])/;

class Chart {
  readonly nodes = new Map<string, Node>();
  readonly edges: Edge[] = [];
  readonly root: Group = { id: '', title: '', items: [] };
  readonly groups = new Map<string, Group>();
  private readonly open: Group[] = [this.root];
  private readonly holder = new Map<string, Group>();
  private text = '';
  private at = 0;

  /** False when something in the line isn't understood. */
  take(line: string): boolean {
    for (let rest = line.trim(); rest !== '' && !rest.startsWith('%%');) {
      const next = this.takeStatement(rest);
      if (next === undefined) return false;
      rest = next.trim();
    }
    return true;
  }

  /** Links and arrows may name a group in place of a node. */
  finish(): boolean {
    for (const id of this.groups.keys()) {
      const held = this.holder.get(id)?.items;
      if (held) held.splice(held.indexOf(id), 1);
      this.nodes.delete(id);
    }
    return this.open.length === 1 && this.nodes.size > 0;
  }

  nameOf(id: string): string {
    const node = this.nodes.get(id);
    return linked(inOneLine(node?.label ?? this.groups.get(id)?.title ?? id), node?.url);
  }

  /** What follows the statement, or undefined when it isn't understood. */
  private takeStatement(text: string): string | undefined {
    const group = /^subgraph(?:\s+([^]*?))?;?$/.exec(text);
    if (group) {
      this.beginGroup(group[1] ?? '');
      return '';
    }
    const end = /^end\s*(?:;|$)/.exec(text);
    if (end) {
      if (this.open.length === 1) return undefined;
      this.open.pop();
      return text.slice(end[0].length);
    }
    const click = /^click\s+(\S+)\s+(?:href\s+)?"([^"]*)"/.exec(text);
    if (click) this.urls.set(click[1]!, click[2]!);
    if (click || LOOKS_RE.test(text) || /^click\s/.test(text)) {
      const over = text.indexOf(';', click?.[0].length ?? 0);
      return over === -1 ? '' : text.slice(over + 1);
    }
    return this.takeChain(text);
  }

  readonly urls = new Map<string, string>();

  private beginGroup(name: string): void {
    const titled = /^(\S+?)\s*\[([^]*)\]$/.exec(name);
    const title = labelText(titled?.[2] ?? name);
    const group: Group = { id: titled?.[1] ?? title, title, items: [] };
    this.open.at(-1)!.items.push(group);
    this.open.push(group);
    if (group.id) this.groups.set(group.id, group);
  }

  private takeChain(text: string): string | undefined {
    this.text = text;
    this.at = 0;
    let from = this.takeNodes();
    while (from) {
      this.match(BLANKS_RE);
      const rest = text.slice(this.at);
      if (rest === '' || rest.startsWith('%%')) return '';
      if (rest.startsWith(';')) return rest.slice(1);
      const link = this.takeLink();
      const to = link && this.takeNodes();
      if (!to || this.edges.length + from.length * to.length > MOST_EDGES) return undefined;
      if (link.line) {
        const { line, label, head, tail } = link;
        for (const a of from) for (const b of to) this.edges.push({ from: a, to: b, line, label, head, tail });
      }
      from = to;
    }
    return undefined;
  }

  private match(re: RegExp): RegExpExecArray | undefined {
    re.lastIndex = this.at;
    const found = re.exec(this.text);
    if (found) this.at = re.lastIndex;
    return found ?? undefined;
  }

  /** `A & B`. */
  private takeNodes(): string[] | undefined {
    const ids: string[] = [];
    do {
      this.match(BLANKS_RE);
      const id = this.match(NAME_RE)?.[0];
      if (id === undefined) return undefined;
      ids.push(id);
      if (!this.takeLooks(id)) return undefined;
      this.match(BLANKS_RE);
    } while (this.match(/&/y));
    return ids;
  }

  /** What stands behind the name of a node. */
  private takeLooks(id: string): boolean {
    const group = this.open.at(-1)!;
    let node = this.nodes.get(id);
    if (!node) {
      node = { id, label: id, shape: 'rect' };
      this.nodes.set(id, node);
      group.items.push(id);
      this.holder.set(id, group);
    } else if (group !== this.root && this.holder.get(id) === this.root) {
      // Named before, and drawn where it is named in a group.
      this.root.items.splice(this.root.items.indexOf(id), 1);
      group.items.push(id);
      this.holder.set(id, group);
    }
    const before = this.at;
    this.match(BLANKS_RE);
    const shape = this.takeShape();
    if (shape) {
      node.label = shape.label || id;
      node.shape = shape.shape;
    } else {
      this.at = before;
    }
    const named = this.match(/@\{((?:"[^"]*"|[^"}])*)\}/y)?.[1];
    if (named !== undefined) {
      node.shape = NAMED_SHAPES[/\bshape\s*:\s*"?([\w-]+)/.exec(named)?.[1] ?? ''] ?? node.shape;
      const label = /\blabel\s*:\s*(?:"([^"]*)"|([^,"]+))/.exec(named);
      if (label) node.label = labelText(label[1] ?? label[2]!) || id;
    }
    this.match(/:::[\w,-]+/y);
    return this.text[this.at] !== ':' && this.text[this.at] !== '@';
  }

  private takeShape(): { readonly label: string; readonly shape: Shape } | undefined {
    for (const [open, close, shape] of SHAPES) {
      if (!this.text.startsWith(open, this.at)) continue;
      const from = this.at + open.length;
      const quoted = /\s*("[^"]*")\s*/y;
      quoted.lastIndex = from;
      const inQuotes = quoted.exec(this.text)?.[1];
      const to = inQuotes === undefined ? this.endOfText(from, close) : quoted.lastIndex;
      const by = close.find((signs) => this.text.startsWith(signs, to));
      if (to < 0 || by === undefined) continue;
      this.at = to + by.length;
      return { label: labelText(inQuotes ?? this.text.slice(from, to)), shape };
    }
    return undefined;
  }

  /** Where a text without quotes ends. It may have brackets of its own. */
  private endOfText(from: number, close: readonly string[]): number {
    let depth = 0;
    for (let i = from; i < this.text.length; i += 1) {
      if (depth === 0 && close.some((signs) => this.text.startsWith(signs, i))) return i;
      if ('([{'.includes(this.text[i]!)) depth += 1;
      else if (')]}'.includes(this.text[i]!)) depth = Math.max(0, depth - 1);
    }
    return -1;
  }

  /** A link without a line is one that isn't to be seen. */
  private takeLink(): (Omit<Edge, 'from' | 'to' | 'line'> & { readonly line?: Edge['line'] | undefined }) | undefined {
    const whole = this.match(LINK_RE)?.[0];
    if (whole !== undefined) {
      this.match(BLANKS_RE);
      const label = this.match(/\|\s*("[^"]*"|[^|]*)\s*\|/y)?.[1] ?? '';
      if (whole.startsWith('~')) return { label: '', head: '', tail: '' };
      return { ...looksOf(whole), label: inOneLine(labelText(label)) };
    }
    const begin = this.match(LINK_WITH_TEXT_RE);
    if (!begin) return undefined;
    const quoted = this.match(/\s*("[^"]*")/y)?.[1];
    const end = LINK_ENDS[begin[1]!]!;
    end.lastIndex = this.at;
    const found = end.exec(this.text);
    if (!found) return undefined;
    const label = quoted ?? this.text.slice(this.at, found.index);
    this.at = end.lastIndex;
    return { ...looksOf(begin[0] + found[0].trim()), label: inOneLine(labelText(label)) };
  }
}

function looksOf(link: string): Pick<Edge, 'line' | 'head' | 'tail'> {
  const last = link.at(-1)!;
  const first = link[0]!;
  return {
    line: link.includes('=') ? 'thick' : link.includes('.') ? 'dotted' : 'solid',
    head: last === '>' || last === 'x' || last === 'o' ? last : '',
    tail: first === '<' ? '>' : first === 'x' || first === 'o' ? first : '',
  };
}

const endSign = (end: End, arrow: string, line: string): string => (end === '>' ? arrow : end || line);

/** `─(yes)─▶`, or `◀─(yes)─` when it is drawn from the right to the left. */
function across(edge: Edge, isTurned = false): string {
  const line = ACROSS[edge.line];
  const middle = edge.label ? `${line}(${edge.label})${line}` : `${line}${line}`;
  const [left, right] = isTurned ? [edge.head, edge.tail] : [edge.tail, edge.head];
  const isPlain = left === '' && right === '';
  return `${left ? endSign(left, '◀', '') : ''}${middle}${right ? endSign(right, '▶', '') : ''}${isPlain ? line : ''}`;
}

const arrowTo = (edge: Edge): string => across({ ...edge, label: '' });

function inline({ label, shape }: Node): string {
  const text = inOneLine(label);
  switch (shape) {
    case 'diamond': return `<${text}>`;
    case 'round': return `(${text})`;
    case 'circle': return `((${text}))`;
    case 'subroutine': return `[[${text}]]`;
    case 'hex': return `{{${text}}}`;
    default: return `[${text}]`;
  }
}

/** All boxes beside each other, when they are few and there is room. */
function inOneRow(chart: Chart, isTurned: boolean, width: number, drawn: Set<Edge>): string | undefined {
  const ids = chart.root.items.filter((item) => typeof item === 'string');
  if (ids.length !== chart.root.items.length || ids.length > MOST_IN_A_ROW || chart.edges.length === 0) return undefined;
  if (isTurned) ids.reverse();
  const between = new Set<Edge>();
  let row = '';
  ids.forEach((id, at) => {
    const node = chart.nodes.get(id)!;
    row += linked(inline(node), node.url);
    const next = ids[at + 1];
    if (next === undefined) return;
    const forth = chart.edges.find((edge) => edge.from === id && edge.to === next);
    const back = forth ? undefined : chart.edges.find((edge) => edge.from === next && edge.to === id);
    const edge = forth ?? back;
    if (edge) between.add(edge);
    row += edge ? ` ${across(edge, edge === back)} ` : '     ';
  });
  if (getDisplayWidth(row) > width) return undefined;
  for (const edge of between) drawn.add(edge);
  return row;
}

function inOneColumn(chart: Chart, isUpward: boolean, width: number, drawn: Set<Edge>): string[] {
  const outgoing = new Map<string, Edge[]>();
  for (const edge of chart.edges) {
    const known = outgoing.get(edge.from);
    if (known) known.push(edge);
    else outgoing.set(edge.from, [edge]);
  }

  const rowsOf = (group: Group, room: number): string[] => {
    const rows: string[] = [];
    const items = isUpward ? group.items.toReversed() : group.items;
    items.forEach((item, at) => {
      if (typeof item !== 'string') {
        rows.push(...framed(item.title, rowsOf(item, room - 2), room));
        return;
      }
      const node = chart.nodes.get(item)!;
      rows.push(...box(node.label, room, node.url));
      const next = items[at + 1];
      const [from, to] = isUpward ? [next, item] : [item, next];
      const direct = typeof from === 'string' && typeof to === 'string'
        ? outgoing.get(from)?.find((edge) => edge.to === to && !drawn.has(edge)) : undefined;
      if (direct) drawn.add(direct);
      // What the last box leads to stands below the whole chart, as does everything in one that is read upward.
      const others = isUpward || (group === chart.root && next === undefined) ? []
        : outgoing.get(item)?.filter((edge) => !drawn.has(edge)) ?? [];
      others.forEach((edge, i) => {
        drawn.add(edge);
        const isLast = i === others.length - 1 && !direct;
        rows.push(...wrapped(`   ${isLast ? '└' : '├'}${arrowTo(edge)} ${chart.nameOf(edge.to)}${edge.label ? ` (${edge.label})` : ''}`, room, 8));
      });
      if (!direct) return;
      const stem = wrapped(`   ${DOWN[direct.line]}${direct.label ? ` ${direct.label}` : ''}`, room, 5);
      const [above, below] = isUpward ? [direct.head, direct.tail] : [direct.tail, direct.head];
      if (above) rows.push(`   ${endSign(above, '▲', '')}`);
      rows.push(...stem);
      if (below) rows.push(`   ${endSign(below, '▼', '')}`);
    });
    return rows;
  };
  return rowsOf(chart.root, width);
}

/** The rows, or undefined when there is something in the chart that they couldn't show. */
export function drawFlowchart(lines: readonly string[], width: number): string[] | undefined {
  const head = /^(?:flowchart|graph)(?:-\w+)?(?:\s+(TB|TD|BT|LR|RL))?\s*(?:;([^]*))?$/i.exec(lines[0] ?? '');
  if (!head) return undefined;
  const chart = new Chart();
  if (![head[2] ?? '', ...lines.slice(1)].every((line) => chart.take(line)) || !chart.finish()) return undefined;
  const links: (readonly [id: string, url: string])[] = [];
  for (const [id, address] of chart.urls) {
    const url = safeTerminalLink(address);
    if (!url) continue;
    links.push([id, url]);
    const node = chart.nodes.get(id);
    if (node) node.url = url;
  }
  const direction = (head[1] ?? 'TD').toUpperCase();
  const drawn = new Set<Edge>();
  const row = direction === 'LR' || direction === 'RL' ? inOneRow(chart, direction === 'RL', width, drawn) : undefined;
  const rows = row === undefined ? inOneColumn(chart, direction === 'BT', width, drawn) : [row];
  for (const edge of chart.edges) {
    if (drawn.has(edge)) continue;
    rows.push(...wrapped(`  ${chart.nameOf(edge.from)} ${arrowTo(edge)}${edge.label ? ` (${edge.label})` : ''} ${chart.nameOf(edge.to)}`, width, 6));
  }
  for (const [id, url] of links) rows.push(...wrapped(linked(`\x1b[38;5;44m↗ ${id}: ${url}\x1b[0m`, url), width, 2));
  return rows;
}
