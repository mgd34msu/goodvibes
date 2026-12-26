/** Reads the paragraphs and tables of a Word text, and of the shapes in Word, Excel and PowerPoint files. */
import { DamagedDocument, LONGEST_PART } from './archive.ts';
import { FormulaText } from './formula.ts';
import { inFont, symbolText } from './symbols.ts';
import { attribute, isOn, relationId, type XmlHandler } from './xml.ts';

export type DocxBlock =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string; readonly listLevel?: number | undefined }
  | { readonly kind: 'table'; readonly rows: readonly (readonly string[])[] };

export function noteMark(kind: string, id: string): string {
  return `[^${kind === 'footnote' ? '' : `${kind}-`}${id}]`;
}

/** What a block says, where it can only be text. */
export function blockText(block: DocxBlock): string {
  if (block.kind === 'table') return block.rows.map((cells) => (cells.some(Boolean) ? cells.join(' | ') : '')).filter(Boolean).join('\n');
  return block.kind === 'paragraph' && block.listLevel !== undefined ? `${'  '.repeat(block.listLevel)}- ${block.text}` : block.text;
}

export const linesOf = (blocks: readonly DocxBlock[]): string => blocks.map(blockText).filter(Boolean).join('\n');

/** Something that was noted on a text, or a text of its own that belongs to it, such as a footnote. */
export interface Remark {
  readonly name: string;
  /** Its opening tag, which says to what it belongs. */
  readonly tag: string;
  readonly text: string;
}

export interface BlockOptions {
  /** What charts and the like say, by the ids with which the text refers to them. Each is taken out where it stands. */
  readonly drawn?: Map<string, readonly DocxBlock[]> | undefined;
  /** What to take of a shape. `place`: what it is the place for, such as the title; none when it is a shape of its own. */
  readonly shape?: ((blocks: readonly DocxBlock[], place: string | undefined) => readonly DocxBlock[]) | undefined;
  /** The names of the elements that hold a remark. */
  readonly remarks?: readonly string[] | undefined;
}

interface Paragraph {
  readonly kind: 'paragraph';
  text: string;
  heading?: number | undefined;
  listLevel?: number | undefined;
  /** The text boxes that hang on it, and what else has no place in a line. */
  readonly behind: DocxBlock[];
}

interface Table {
  readonly kind: 'table';
  readonly rows: Array<readonly string[]>;
}

interface Row {
  readonly kind: 'row';
  readonly table: Table | undefined;
  readonly cells: string[];
}

interface Cell {
  readonly kind: 'cell';
  readonly row: Row | undefined;
  readonly lines: string[];
  columns: number;
}

interface Shape {
  readonly kind: 'shape';
  place?: string | undefined;
  readonly blocks: DocxBlock[];
}

interface OpenRemark {
  readonly kind: 'remark';
  readonly name: string;
  readonly tag: string;
  readonly lines: string[];
  isOver: boolean;
}

/** They all say the same in different ways, so only the first is read. */
interface Alternatives {
  readonly kind: 'alternatives';
  isTaken: boolean;
}

/** What a paragraph or a table can belong to. */
type Holder = Paragraph | Cell | Shape | OpenRemark;
type Open = Holder | Table | Row | Alternatives;

interface Frame {
  readonly name: string;
  readonly it: Open;
  /** The innermost one here. */
  readonly holder: Holder | undefined;
}

/**
 * What was deleted, or is also where it was moved to; how a Japanese word is read, which Word shows only as a small aid;
 * what the looks were before a change; and the places of the tab stops.
 */
const LEFT_OUT: ReadonlySet<string> = new Set(['del', 'moveFrom', 'rt', 'pPrChange', 'rPrChange', 'sectPrChange', 'tblPrChange', 'trPrChange', 'tcPrChange', 'tabs']);
/** What an open element, a block and a cell take in memory besides their texts, in characters. */
const OPEN_CHARS = 200;
const BLOCK_CHARS = 50;
const CELL_CHARS = 20;
/** Far deeper than text boxes and tables stand in each other in any real document. */
const DEEPEST = 500;
/** Word allows no more. */
const MOST_CELL_COLUMNS = 63;

const isHolder = (it: Open): it is Holder => it.kind === 'paragraph' || it.kind === 'cell' || it.kind === 'shape' || it.kind === 'remark';

/** Gets the elements of a text. What is over is in `blocks`, and its remarks come from `takeRemarks`. */
export class BlockReader implements XmlHandler {
  readonly blocks: DocxBlock[] = [];
  /** How much text there was so far. */
  said = 0;
  /** The headers and footers on the pages of a Word text, by the ids with which it refers to them. */
  readonly onPages = new Set<string>();
  /** Those that are only for the even pages, if the document tells them apart. */
  readonly onEvenPages = new Set<string>();

  private readonly remarks: OpenRemark[] = [];
  private readonly frames: Frame[] = [];
  /** How many of the frames have each name. */
  private readonly openNames = new Map<string, number>();
  /** What is in memory of what isn't over, in characters. */
  private held = 0;
  private openTexts = 0;
  private formula: { readonly text: FormulaText; held: number } | undefined;
  /** The font of the letters, as far as it is named. */
  private font = '';
  /** An old field to tick or to choose from. */
  private field: { isTicked: boolean; readonly choices: string[]; chosen?: number | undefined } | undefined;
  /** A section has the headers and footers of the one before where it names none. */
  private readonly pages = { default: new Map<string, string>(), first: new Map<string, string>(), even: new Map<string, string>() };
  private hasFirstPage = false;

  constructor(private readonly options: BlockOptions = {}) {}

  get wantsText(): boolean {
    return this.openTexts > 0 || this.frames.at(-1)?.name === 'text';
  }

  /** The remarks that are over, in their order. */
  takeRemarks(): readonly Remark[] {
    const firstOpen = this.remarks.findIndex((remark) => !remark.isOver);
    return this.remarks.splice(0, firstOpen < 0 ? this.remarks.length : firstOpen)
      .map(({ name, tag, lines }) => ({ name, tag, text: lines.filter(Boolean).join('\n').trim() }));
  }

  open(name: string, tag: string): boolean | void {
    if (LEFT_OUT.has(name)) return false;
    if (name === 't') this.openTexts += 1;
    if (this.formula) {
      this.formula.held += OPEN_CHARS;
      this.hold(OPEN_CHARS);
      this.formula.text.begin(name, tag);
      return;
    }
    if (this.options.remarks?.includes(name)) {
      const remark: OpenRemark = { kind: 'remark', name, tag, lines: [], isOver: false };
      this.remarks.push(remark);
      return this.begin(name, remark);
    }
    const around = this.frames.at(-1)?.it;
    const holder = this.frames.at(-1)?.holder;
    switch (name) {
      case 't': return;
      case 'r': this.font = ''; return;
      // The comments of Excel and PowerPoint stand in a `text`.
      case 'p': case 'text': return this.begin(name, { kind: 'paragraph', text: '', behind: [] });
      case 'tbl': return this.begin(name, { kind: 'table', rows: [] });
      case 'tr': return this.begin(name, { kind: 'row', table: around?.kind === 'table' ? around : undefined, cells: [] });
      case 'tc': return this.begin(name, { kind: 'cell', row: around?.kind === 'row' ? around : undefined, lines: [], columns: 1 });
      case 'sp': return this.begin(name, { kind: 'shape', blocks: [] });
      case 'AlternateContent': return this.begin(name, { kind: 'alternatives', isTaken: false });
      case 'Choice': case 'Fallback':
        if (around?.kind !== 'alternatives') return;
        if (around.isTaken) return false;
        around.isTaken = true;
        return;
      case 'oMath':
        this.formula = { text: new FormulaText(), held: 0 };
        this.formula.text.begin(name, tag);
        return;
      case 'chart': case 'altChunk': return this.putDrawn(relationId(tag));
      case 'relIds': return this.putDrawn(attribute(tag, 'dm') ?? '');
      // Words as a picture, such as those across a whole page.
      case 'textpath': return this.put({ kind: 'paragraph', text: (attribute(tag, 'string') ?? '').trim() });

      case 'tab': case 'ptab': return this.write('\t');
      case 'br': case 'cr': return this.write('\n');
      case 'noBreakHyphen': return this.write('-');
      case 'footnoteReference': case 'endnoteReference': case 'commentReference':
        return this.write(noteMark(name.slice(0, -'Reference'.length), attribute(tag, 'id') ?? ''));
      case 'rFonts': this.font = attribute(tag, 'ascii') ?? attribute(tag, 'hAnsi') ?? ''; return;
      case 'sym': {
        const char = attribute(tag, 'char');
        if (char !== undefined) return this.write(symbolText(attribute(tag, 'font') ?? '', char));
        // In a drawing it says which font the symbols among the letters have.
        this.font = attribute(tag, 'typeface') ?? '';
        return;
      }

      case 'checkBox': case 'ddList': this.field = { isTicked: false, choices: [] }; return;
      case 'checked': case 'default':
        if (!this.field) return;
        this.field.isTicked = isOn(tag);
        this.field.chosen ??= Number(attribute(tag, 'val'));
        return;
      case 'result': if (this.field) this.field.chosen = Number(attribute(tag, 'val')); return;
      case 'listEntry': this.field?.choices.push(attribute(tag, 'val') ?? ''); return;

      case 'headerReference': case 'footerReference': {
        const type = attribute(tag, 'type');
        this.pages[type === 'first' || type === 'even' ? type : 'default'].set(name, relationId(tag));
        return;
      }
      case 'titlePg': this.hasFirstPage = isOn(tag); return;
      default: if (holder) this.settingOf(holder, name, tag);
    }
  }

  private settingOf(holder: Holder, name: string, tag: string): void {
    if (holder.kind === 'paragraph') {
      if (name === 'pStyle') {
        const heading = /^(?:Heading|Title)(\d)?$/i.exec(attribute(tag, 'val') ?? '');
        if (heading) holder.heading = Math.min(6, Math.max(1, Number(heading[1] ?? 1)));
      } else if (name === 'numPr') holder.listLevel = 0;
      else if (name === 'ilvl') holder.listLevel = Math.min(8, Number(attribute(tag, 'val')) || 0);
      else if (name === 'numId' && attribute(tag, 'val') === '0') holder.listLevel = undefined;
    } else if (holder.kind === 'cell') {
      if (name === 'gridSpan') holder.columns = Math.min(MOST_CELL_COLUMNS, Math.max(1, Number(attribute(tag, 'val')) || 1));
    } else if (holder.kind === 'shape') {
      if (name === 'ph') holder.place = attribute(tag, 'type') ?? 'obj';
    }
  }

  close(name: string): void {
    if (name === 't' && this.openTexts > 0) this.openTexts -= 1;
    if (this.formula) {
      const said = this.formula.text.end();
      if (said === undefined) return;
      this.held -= this.formula.held;
      this.formula = undefined;
      this.write(said);
    } else if (this.openNames.get(name)) {
      while (this.frames.at(-1)?.name !== name) this.closeLast();
      this.closeLast();
    } else if (name === 'sectPr') {
      this.endSection();
    } else if (this.field && (name === 'checkBox' || name === 'ddList')) {
      const { isTicked, choices, chosen = 0 } = this.field;
      this.field = undefined;
      this.write(name === 'ddList' ? choices[chosen] ?? '' : isTicked ? '☒' : '☐');
    }
  }

  text(text: string): void {
    // Between the elements in it, a `text` has none of its own.
    if (this.openTexts === 0 && text.trim() === '') return;
    if (!this.formula) return this.write(this.font === '' ? text : inFont(this.font, text));
    this.formula.held += text.length;
    this.hold(text.length);
    this.formula.text.add(text);
  }

  /** To be called when no more comes: what isn't over is taken as it is. */
  end(): void {
    while (this.frames.length > 0) this.closeLast();
  }

  private endSection(): void {
    for (const id of [...(this.hasFirstPage ? this.pages.first.values() : []), ...this.pages.default.values()]) this.onPages.add(id);
    for (const id of this.pages.even.values()) this.onEvenPages.add(id);
    this.hasFirstPage = false;
  }

  private putDrawn(id: string): void {
    for (const block of this.options.drawn?.get(id) ?? []) this.put(block);
    this.options.drawn?.delete(id);
  }

  private hold(chars: number): void {
    this.held += chars;
    if (this.held > LONGEST_PART) throw new DamagedDocument('The file is refused: one row, paragraph or table in it is too long to be real.');
  }

  private begin(name: string, it: Open): void {
    this.hold(OPEN_CHARS);
    if (this.frames.length >= DEEPEST) throw new DamagedDocument('The file is refused: too much in it stands in each other to be real.');
    this.frames.push({ name, it, holder: isHolder(it) ? it : this.frames.at(-1)?.holder });
    this.openNames.set(name, (this.openNames.get(name) ?? 0) + 1);
  }

  /** Puts something into the line that is being read. */
  private write(text: string): void {
    if (text === '') return;
    this.said += text.length;
    const holder = this.frames.at(-1)?.holder;
    if (holder) this.hold(text.length);
    if (holder?.kind === 'paragraph') holder.text += text;
    else this.put({ kind: 'paragraph', text: text.trim() });
  }

  private put(block: DocxBlock): void {
    if (block.kind !== 'table' && block.text === '') return;
    const holder = this.frames.at(-1)?.holder;
    if (!holder) {
      this.blocks.push(block);
      return;
    }
    this.hold(BLOCK_CHARS);
    if (holder.kind === 'paragraph') holder.behind.push(block);
    else if (holder.kind === 'shape') holder.blocks.push(block);
    else holder.lines.push(blockText(block));
  }

  private closeLast(): void {
    const last = this.frames.pop();
    if (!last) return;
    this.openNames.set(last.name, (this.openNames.get(last.name) ?? 1) - 1);
    this.held -= OPEN_CHARS;
    const { it } = last;
    switch (it.kind) {
      case 'paragraph': {
        const text = it.text.trim();
        this.put(it.heading === undefined ? { kind: 'paragraph', text, ...(it.listLevel === undefined ? {} : { listLevel: it.listLevel }) } : { kind: 'heading', level: it.heading, text });
        for (const block of it.behind) this.put(block);
        break;
      }
      case 'table': if (it.rows.length > 0) this.put({ kind: 'table', rows: it.rows }); break;
      case 'row':
        if (it.table && it.cells.length > 0) it.table.rows.push(it.cells);
        else if (it.cells.length > 0) this.put({ kind: 'table', rows: [it.cells] });
        break;
      case 'cell': {
        const text = it.lines.filter(Boolean).join('\n').trim();
        this.hold(it.columns * CELL_CHARS);
        if (it.row) it.row.cells.push(text, ...Array<string>(it.columns - 1).fill(''));
        else this.put({ kind: 'paragraph', text });
        break;
      }
      case 'shape': for (const block of this.options.shape?.(it.blocks, it.place) ?? it.blocks) this.put(block); break;
      case 'remark': it.isOver = true; break;
      default:
    }
    if (this.frames.length === 0) this.held = 0;
  }
}
