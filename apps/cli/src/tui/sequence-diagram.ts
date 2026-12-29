import { appendZeroWidthCluster, sanitizeCellChar } from './cell-grid.ts';
import { inOneLine, labelText, wrapped } from './diagram-text.ts';
import { wrapLines } from './surface-kit.ts';
import { getDisplayWidth, graphemeDisplayWidth, segmentGraphemes } from './width.ts';

/** Sequence diagrams of Mermaid as rows of text. */

interface Message {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly isDotted: boolean;
  readonly head: '▶' | '▷' | 'x';
  readonly isBothWays: boolean;
}

/** A message, or a row of its own such as a note or where a loop begins. */
type Step = Message | string;

const NARROWEST = 12;
const WIDEST = 24;
/** A message is written past the one it goes to when there is little room before that. */
const TEXT_WIDTH = 40;
/** With less room than this up to the edge it begins further to the left. */
const NARROWEST_TEXT = 14;

// No name begins or ends with a blank, or a line with many of them would be read again from each one.
const MESSAGE_RE = /^([^:]+?)(?<!\s)\s*(<<-->>|<<->>|-->>|->>|--x|-x|--\)|-\)|-->|->)\s*(?:[+-]\s*)?(?!\s)([^:<>+]+?)(?<!\s)\s*(?::\s*([^]*))?$/;
const NOTE_RE = /^note\s+(left\s+of|right\s+of|over)\s+(?!\s)([^:]+?)(?<!\s)\s*:\s*([^]*)$/i;
const WHO_RE = /^(?:create\s+)?(?:participant|actor)\s+(?!\s)([^@{}]+?)(?:(?<!\s)\s+as\s+([^]+))?$/;
const BLOCK_RE = /^(loop|alt|opt|par|critical|break|rect|box)(?:\s+([^]*))?$/;
const BRANCH_RE = /^(else|and|option)(?:\s+([^]*))?$/;

class Sequence {
  readonly names: string[] = [];
  readonly steps: Step[] = [];
  title = '';
  private readonly ids = new Map<string, number>();
  private readonly blocks: string[] = [];
  private number: number | undefined;
  private numberBy = 1;

  /** False when the line isn't understood. */
  take(line: string): boolean {
    if (line === '' || line.startsWith('%%') || /^(?:activate|deactivate)\s/.test(line) || /^acc(?:Title|Descr)\s*:/.test(line)) return true;
    const title = /^title\s*:?\s+([^]*)$/.exec(line);
    if (title) {
      this.title = labelText(title[1]!);
      return true;
    }
    const numbered = /^autonumber(?:\s+(off|\d+)(?:\s+(\d+))?)?$/.exec(line);
    if (numbered) {
      this.number = numbered[1] === 'off' ? undefined : Number(numbered[1] ?? 1);
      this.numberBy = Number(numbered[2] ?? 1);
      return true;
    }
    const who = WHO_RE.exec(line);
    if (who) {
      this.idOf(who[1]!, who[2]);
      return true;
    }
    const over = /^destroy\s+([^]+)$/.exec(line);
    if (over) return this.steps.push(`╌╌ ${this.names[this.idOf(over[1]!)]!} is over`) > 0;
    const note = NOTE_RE.exec(line);
    if (note) {
      const about = note[2]!.split(',').map((id) => this.names[this.idOf(id.trim())]!).join(', ');
      return this.steps.push(`╌╌ Note ${note[1]!.toLowerCase().replace(/\s+/g, ' ')} ${about}: ${inOneLine(labelText(note[3]!))}`) > 0;
    }
    return this.takeBlock(line) || this.takeMessage(line);
  }

  get isWhole(): boolean {
    return this.blocks.length === 0 && this.names.length > 0;
  }

  private takeBlock(line: string): boolean {
    if (line === 'end') {
      const block = this.blocks.pop();
      if (block === undefined) return false;
      if (block) this.steps.push(`└╌ end of ${block}`);
      return true;
    }
    const block = BLOCK_RE.exec(line);
    if (block) {
      // These two only give a colour to what is in them.
      const isColour = block[1] === 'rect' || block[1] === 'box';
      this.blocks.push(isColour ? '' : block[1]!);
      if (!isColour) this.steps.push(`┌╌ ${block[1]!}${block[2] ? `: ${inOneLine(labelText(block[2]))}` : ''}`);
      return true;
    }
    const branch = this.blocks.length > 0 ? BRANCH_RE.exec(line) : null;
    if (branch) this.steps.push(`├╌ ${branch[1]!}${branch[2] ? `: ${inOneLine(labelText(branch[2]))}` : ''}`);
    return branch !== null;
  }

  private takeMessage(line: string): boolean {
    const found = MESSAGE_RE.exec(line);
    if (!found) return false;
    const [, from, arrow, to, text = ''] = found;
    const said = labelText(text);
    this.steps.push({
      from: this.idOf(from!),
      to: this.idOf(to!),
      text: this.number === undefined ? said : `${this.number}. ${said}`,
      isDotted: arrow!.includes('--'),
      head: arrow!.endsWith('x') ? 'x' : arrow!.endsWith(')') ? '▷' : '▶',
      isBothWays: arrow!.startsWith('<'),
    });
    if (this.number !== undefined) this.number += this.numberBy;
    return true;
  }

  private idOf(id: string, name?: string): number {
    let at = this.ids.get(id);
    if (at === undefined) {
      at = this.names.length;
      this.ids.set(id, at);
      this.names.push(inOneLine(labelText(id)));
    }
    if (name) this.names[at] = inOneLine(labelText(name)) || id;
    return at;
  }
}

/** The rows, or undefined when there is something in the diagram that they couldn't show. */
export function drawSequence(lines: readonly string[], width: number): string[] | undefined {
  if (lines[0] !== 'sequenceDiagram') return undefined;
  const sequence = new Sequence();
  if (!lines.slice(1).every((line) => sequence.take(line)) || !sequence.isWhole) return undefined;
  const { names, steps, title } = sequence;
  const gap = Math.max(NARROWEST, Math.min(WIDEST, Math.floor(width / names.length)));
  const columnOf = (at: number): number => at * gap + Math.floor(gap / 2);
  const head = title ? wrapped(title, width) : [];
  if (columnOf(names.length - 1) >= width - 1) return [...head, ...steps.flatMap((step) => asSentence(step, names, width))];

  const lifelines = (): string[] => {
    const row = new Array<string>(width).fill(' ');
    names.forEach((_, at) => { row[columnOf(at)] = '│'; });
    return row;
  };
  const said = (row: readonly string[]): string => row.join('').trimEnd();
  const drawMessage = ({ from, to, text, isDotted, head: end, isBothWays }: Message): string[] => {
    const left = columnOf(Math.min(from, to));
    const right = columnOf(Math.max(from, to));
    const rows: string[] = [];
    if (text) {
      const room = width - left - 2;
      const widest = Math.max(right - left - 3, TEXT_WIDTH);
      const written = wrapLines(text, Math.min(room < NARROWEST_TEXT ? width : room, widest));
      const start = Math.min(left + 2, width - Math.max(...written.map((line) => getDisplayWidth(line))));
      for (const line of written) {
        const row = lifelines();
        placeDisplayText(row, start, line);
        rows.push(said(row));
      }
    }
    if (from === to) {
      for (const turn of ['├──┐', '│◀─┘']) {
        const row = lifelines();
        placeDisplayText(row, left, turn);
        rows.push(said(row));
      }
      return rows;
    }
    const row = lifelines();
    row.fill(isDotted ? '┄' : '─', left + 1, right);
    if (from < to || isBothWays) row[right - 1] = end;
    if (from > to || isBothWays) row[left + 1] = end === '▶' ? '◀' : end === '▷' ? '◁' : end;
    return [...rows, said(row)];
  };

  return [
    ...head,
    ...headings(names, gap, columnOf, width),
    said(lifelines()),
    ...steps.flatMap((step) => (typeof step === 'string' ? wrapped(step, width, 3) : drawMessage(step))),
  ];
}

/** Everybody's name above the line that stands for them. */
function headings(names: readonly string[], gap: number, columnOf: (at: number) => number, width: number): string[] {
  const written = names.map((name) => (getDisplayWidth(name) + 2 <= gap ? [`[${name}]`] : wrapLines(name, gap - 1)));
  return Array.from({ length: Math.max(...written.map((lines) => lines.length)) }, (_, at) => {
    const row = new Array<string>(width).fill(' ');
    written.forEach((lines, who) => {
      const line = lines[at] ?? '';
      const wide = getDisplayWidth(line);
      placeDisplayText(row, Math.max(0, Math.min(width - wide, columnOf(who) - Math.floor(wide / 2))), line);
    });
    return row.join('').trimEnd();
  });
}

/** For more of them than fit beside each other. */
function asSentence(step: Step, names: readonly string[], width: number): string[] {
  if (typeof step === 'string') return wrapped(step, width, 3);
  const line = step.isDotted ? '┄┄' : '──';
  const text = step.text ? `: ${inOneLine(step.text)}` : '';
  return wrapped(`[${names[step.from]!}] ${step.isBothWays ? '◀' : ''}${line}${step.head} [${names[step.to]!}]${text}`, width, 4);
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
