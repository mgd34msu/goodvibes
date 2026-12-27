import { stringToLine, type Line } from './cell-grid.ts';
import { framed, inOneLine, labelText, wrapped } from './diagram-text.ts';
import { drawFlowchart } from './flowchart.ts';
import { drawSequence } from './sequence-diagram.ts';
import { getDisplayWidth, stripAnsi } from './width.ts';

/**
 * Mermaid diagrams as rows of text: flowcharts, sequences, states and pies. A diagram is drawn only when each of its
 * lines is understood, so that none is missing without a word; every other one is shown as the text it is.
 */

const MIN_WIDTH = 20;
/** Longer lines aren't written by hand, and reading them again and again would take long. */
const MOST_CHARS_IN_A_LINE = 2_000;

type Draw = (lines: readonly string[], width: number) => string[] | undefined;

const KINDS: readonly (readonly [begins: RegExp, kind: string, draw: Draw])[] = [
  [/^(?:flowchart|graph)\b/i, 'flowchart', drawFlowchart],
  [/^sequenceDiagram\b/, 'sequence', drawSequence],
  [/^stateDiagram\b/, 'state', drawStates],
  [/^pie\b/, 'pie', drawPie],
];

/** A row, written once the names of all states are known, or what stands within a state. */
type StateStep = (() => string) | StateParts;

interface StateParts {
  readonly id: string;
  readonly steps: StateStep[];
}

const STATE_ID = '(?:\\[\\*\\]|[\\p{L}\\p{N}_.-]+)';
const CHANGE_RE = new RegExp(`^(${STATE_ID})(?::::[\\w-]+)?\\s*-->\\s*(${STATE_ID})(?::::[\\w-]+)?(?:\\s*:\\s*([^]+))?$`, 'u');
const STATE_RE = new RegExp(`^state\\s+(?:"([^"]*)"\\s+as\\s+)?(${STATE_ID})\\s*(?:<<(fork|join|choice)>>)?\\s*(\\{)?$`, 'u');
const SAYS_RE = new RegExp(`^(${STATE_ID})(?::::[\\w-]+)?(?:\\s*:\\s*([^]+))?$`, 'u');
const STATE_NOTE_RE = new RegExp(`^note\\s+(left|right)\\s+of\\s+(${STATE_ID})(?:\\s*:\\s*([^]*))?$`, 'u');

function drawStates(lines: readonly string[], width: number): string[] | undefined {
  if (!/^stateDiagram(?:-v2)?$/.test(lines[0]!)) return undefined;
  const names = new Map<string, string>();
  const mentioned = new Set<string>();
  const root: StateParts = { id: '', steps: [] };
  const open = [root];
  let note: { readonly at: string; readonly lines: string[] } | undefined;
  const nameOf = (id: string): string => (id === '[*]' ? '◉' : `[${names.get(id) ?? id}]`);
  const say = (step: StateStep): void => { open.at(-1)!.steps.push(step); };
  const sayNote = (at: string, text: string): void => say(() => `╌╌ Note at ${nameOf(at)}: ${inOneLine(labelText(text))}`);
  /** One that nothing leads to or from has a row of its own. */
  const sayAlone = (id: string): void => say(() => (mentioned.has(id) ? '' : nameOf(id)));

  for (const line of lines.slice(1)) {
    if (note) {
      if (/^end\s+note$/.test(line)) {
        sayNote(note.at, note.lines.join(' '));
        note = undefined;
      } else {
        note.lines.push(line);
      }
      continue;
    }
    if (line === '' || line.startsWith('%%') || /^(?:direction|classDef|class|style|hide|scale)\s/.test(line)) continue;
    if (line === '}') {
      if (open.length === 1) return undefined;
      open.pop();
      continue;
    }
    // Two parts that go on beside each other.
    if (line === '--') {
      say(() => '╌╌ at the same time');
      continue;
    }
    const change = CHANGE_RE.exec(line);
    if (change) {
      const [, from, to, label] = change;
      mentioned.add(from!).add(to!);
      say(() => `${nameOf(from!)} ──${label ? `(${inOneLine(labelText(label))})──` : ''}▶ ${nameOf(to!)}`);
      continue;
    }
    const noted = STATE_NOTE_RE.exec(line);
    if (noted) {
      if (noted[3] === undefined) note = { at: noted[2]!, lines: [] };
      else sayNote(noted[2]!, noted[3]);
      continue;
    }
    const state = STATE_RE.exec(line);
    if (state) {
      const [, name, id, , opens] = state;
      if (name) names.set(id!, inOneLine(labelText(name)));
      if (opens) {
        const inner: StateParts = { id: id!, steps: [] };
        say(inner);
        open.push(inner);
      } else {
        sayAlone(id!);
      }
      continue;
    }
    const says = SAYS_RE.exec(line);
    if (!says) return undefined;
    if (says[2]) say(() => `${nameOf(says[1]!)} ${inOneLine(labelText(says[2]!))}`);
    else sayAlone(says[1]!);
  }
  if (note || open.length > 1) return undefined;

  const rowsOf = (steps: readonly StateStep[], room: number): string[] => steps.flatMap((step) => {
    if (typeof step !== 'function') return framed(names.get(step.id) ?? step.id, rowsOf(step.steps, room - 2), room);
    const text = step();
    return text ? wrapped(text, room, 4) : [];
  });
  const rows = rowsOf(root.steps, width);
  return rows.length > 0 ? rows : undefined;
}

const WIDEST_NAME = 24;
const NARROWEST_BAR = 10;
const WIDEST_BAR = 30;

function drawPie(lines: readonly string[], width: number): string[] | undefined {
  const head = /^pie(?:\s+showData)?(?:\s+title\s+([^]+))?$/.exec(lines[0]!);
  if (!head) return undefined;
  let title = head[1] ?? '';
  const slices: { readonly name: string; readonly value: number }[] = [];
  for (const line of lines.slice(1)) {
    if (line === '' || line === 'showData' || line.startsWith('%%') || /^acc(?:Title|Descr)\s*:/.test(line)) continue;
    const named = /^title\s+([^]+)$/.exec(line);
    if (named) {
      title = named[1]!;
      continue;
    }
    const slice = /^("[^"]*"|'[^']*')\s*:\s*(\d+(?:\.\d+)?)$/.exec(line);
    if (!slice) return undefined;
    slices.push({ name: inOneLine(labelText(slice[1]!)), value: Number(slice[2]) });
  }
  const total = slices.reduce((sum, { value }) => sum + value, 0);
  if (!(total > 0) || !Number.isFinite(total)) return undefined;

  const shares = slices.map(({ value }) => `${((value / total) * 100).toFixed(1).padStart(5)}% (${value})`);
  const room = width - Math.max(...shares.map((share) => share.length)) - 4;
  const names = Math.min(WIDEST_NAME, room - NARROWEST_BAR, Math.max(...slices.map(({ name }) => getDisplayWidth(name))));
  const bar = Math.max(1, Math.min(WIDEST_BAR, room - Math.max(0, names)));
  return [
    ...(title ? wrapped(labelText(title), width) : []),
    ...slices.flatMap(({ name, value }, at) => {
      const wide = getDisplayWidth(name);
      const filled = Math.round((value / total) * bar);
      const drawn = `${'█'.repeat(filled)}${'░'.repeat(bar - filled)}  ${shares[at]!}`;
      // A name that is too long for its column stands above its bar.
      return wide <= names
        ? [`${name}${' '.repeat(names - wide)}  ${drawn}`]
        : [...wrapped(name, width), `${' '.repeat(Math.max(0, names) + 2)}${drawn}`];
    }),
  ];
}

/** The lines without what stands above the diagram itself, and the title that may be named there. */
function readHead(lines: readonly string[]): { readonly title: string; readonly body: readonly string[] } {
  let from = 0;
  let title = '';
  while (lines[from] === '') from += 1;
  if (lines[from] === '---') {
    const to = lines.indexOf('---', from + 1);
    if (to === -1) return { title, body: [] };
    title = labelText(/^title\s*:\s*([^]+)$/.exec(lines.slice(from, to).find((line) => line.startsWith('title')) ?? '')?.[1] ?? '');
    from = to + 1;
  }
  while (from < lines.length && (lines[from] === '' || lines[from]!.startsWith('%%'))) from += 1;
  return { title, body: lines.slice(from) };
}

/** Nothing when there is too little room, or something in the diagram that couldn't be shown. */
export function renderMermaidBlock(codeLines: readonly string[], width: number): Line[] | null {
  if (width < MIN_WIDTH || codeLines.some((line) => line.length > MOST_CHARS_IN_A_LINE)) return null;
  const { title, body } = readHead(codeLines.map((line) => stripAnsi(line).trim()));
  const [, kind, draw] = KINDS.find(([begins]) => begins.test(body[0] ?? '')) ?? [];
  const rows = draw?.(body, width - 2);
  if (!rows) return null;
  return [
    stringToLine(`\x1b[38;5;44mmermaid · ${kind}\x1b[0m`, { width, chrome: true }),
    ...[...(title ? wrapped(title, width - 2) : []), ...rows].map((row) => stringToLine(`  ${row}`, { width, verbatim: true })),
  ];
}
