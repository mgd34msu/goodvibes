/**
 * What a terminal shows after the output it was given: its screen and the other one that full-screen programs draw on, the lines
 * above, the cursor, and what programs have switched on, such as arrow keys of their own or the mouse. It follows the terminal of
 * the web app, and `text()` is what brings an empty one of those to the same place.
 *
 * It reads only what `stripDangerousTerminalEscapesStreaming` lets through.
 */

/** As many lines as the terminal of the web app keeps above its screen. */
const MOST_ABOVE = 5000;

/** How a cell looks, or what follows. Each is made once, so that two are the same only when they are one. */
interface Look {
  /** What sets it after a reset, for `CSI m`. */
  readonly codes: string;
  /** The link it belongs to, as OSC 8 names it. */
  readonly link: string;
  /** It can be seen without a character. */
  readonly isSeenEmpty: boolean;
}

const PLAIN: Look = { codes: '', link: '', isSeenEmpty: false };

type Codes = ReadonlyMap<string, string>;

const NO_CODES: Codes = new Map();
/** What `CSI m` switches on, by what it replaces. */
const ON: Readonly<Record<number, readonly [kind: string, code: string]>> = {
  1: ['bold', '1'], 2: ['dim', '2'], 3: ['italic', '3'], 4: ['underline', '4'], 5: ['blink', '5'], 7: ['inverse', '7'], 8: ['hidden', '8'],
  9: ['strike', '9'], 21: ['underline', '4:2'], 53: ['overline', '53'],
};
const OFF: Readonly<Record<number, readonly string[]>> = {
  22: ['bold', 'dim'], 23: ['italic'], 24: ['underline'], 25: ['blink'], 27: ['inverse'], 28: ['hidden'], 29: ['strike'], 39: ['text'],
  49: ['behind'], 55: ['overline'], 59: ['line'],
};
const COLORS: Readonly<Record<number, string>> = { 38: 'text', 48: 'behind', 58: 'line' };
const SEEN_EMPTY = ['behind', 'inverse', 'underline', 'strike', 'overline'];

/** The characters of `ESC ( 0`, with which programs draw boxes. */
const BOX_LETTERS = '`abcdefghijklmnopqrstuvwxyz{|}~';
const BOX_SIGNS = '◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·';

/** What tells a program of the mouse, and how: of each only one is on. */
const MOUSE = [[9, 1000, 1002, 1003], [1006, 1016]];
const BLINKS = 12;
/** The DEC modes that stay, except those for the other screen and for the place the cursor is counted from. */
const MODES = new Set([1, 7, BLINKS, 25, 45, 66, 1004, 2004, 2026, ...MOUSE.flat()]);
const ON_FROM_THE_START = new Set([7, 25]);

const CONTROL = /[\x00-\x1f]/g;
const SEQUENCE = /\x1b(?:\[([<-?]?)([0-;]*)([ -/]*)([@-~])|\]8;([^\x1b]*)\x1b\\|([ -/]*)([0-Z\\^-~])|\[[0-?]*[ -/]*[@-~])/y;
const UNFINISHED = /\x1b(?:\[[0-?]*[ -/]*|\]8?|\]8;[^\x1b]*\x1b?|[ -/]*)$/y;
const NOT_PLAIN = /[^\x20-\x7e]/;
const WITHOUT_WIDTH = /^(?!\u00ad)[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff]$/u;

const isWide = (code: number): boolean => code >= 0x1100 && (
  code <= 0x115f || code === 0x2329 || code === 0x232a || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) || (code >= 0xac00 && code <= 0xd7a3)
  || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
  || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x20000 && code <= 0x2fffd) || (code >= 0x30000 && code <= 0x3fffd)
);

const widthOf = (sign: string, code: number): 0 | 1 | 2 => {
  if (code < 0x300) return 1;
  return WITHOUT_WIDTH.test(sign) ? 0 : isWide(code) ? 2 : 1;
};

const number = (text: string | undefined): number => Number(text) || 0;
/** As numbers of a sequence count: none and 0 are 1. */
const steps = (text: string | undefined): number => number(text) || 1;
const within = (value: number, from: number, to: number): number => Math.min(to, Math.max(from, value));

/** From one look to another. */
const change = (from: Look, to: Look): string =>
  `${from.codes === to.codes ? '' : `\x1b[0${to.codes && `;${to.codes}`}m`}${from.link === to.link ? '' : `\x1b]8;${to.link || ';'}\x1b\\`}`;

/** A cell in which nothing was written, or what was there is erased. */
const NOTHING = '\0';
const ONLY_BEHIND = /^(?:4\d|10\d|48;[\d;]+)$/;
const WITHOUT_TEXT = /^(?:$|\x1b\[[\d;]*m\x1b\[K)/;

/** One line of the screen. */
class Row {
  /** Its first character went on from the end of the line before. */
  isWrapped = false;
  /** What was written from the left to the right, for as long as nothing else was done with it: most lines stay like that. */
  private runs: { text: string; readonly look: Look }[] | undefined = [];
  private length = 0;
  /** The second half of a wide character is ''. */
  private signs: string[] = [];
  private looks: Look[] = [];

  /** Text whose characters are one cell wide each. */
  write(x: number, text: string, look: Look): void {
    if (this.runs && x === this.length) {
      const last = this.runs.at(-1);
      if (last?.look === look) last.text += text;
      else this.runs.push({ text, look });
      this.length += text.length;
      return;
    }
    this.open(x + text.length);
    for (let at = 0; at < text.length; at += 1) this.put(x + at, text[at]!, look);
  }

  /** One character, with the cells it takes. */
  set(x: number, sign: string, look: Look, width: number): void {
    this.open(x + width);
    if (width === 2) this.put(x + 1, NOTHING, look);
    this.put(x, sign, look);
    if (width === 2) this.signs[x + 1] = '';
  }

  /** A mark that belongs to the character before it. */
  join(x: number, mark: string): void {
    this.open(x);
    const at = this.signs[x - 1] === '' && x > 1 ? x - 2 : x - 1;
    this.signs[at] = `${this.signs[at] === NOTHING ? ' ' : this.signs[at]}${mark}`;
  }

  /** What writes the character of a cell, and where that begins. */
  textAt(x: number): { readonly x: number; readonly text: string } {
    this.open(x + 1);
    const at = this.signs[x] === '' && x > 0 ? x - 1 : x;
    const look = this.looks[at]!;
    return { x: at, text: change(PLAIN, look) + this.signs[at]!.replace(NOTHING, ' ') + change(look, PLAIN) };
  }

  /** How far something is written in it. */
  get end(): number {
    return this.runs ? this.length : this.signs.findLastIndex((sign) => sign !== NOTHING) + 1;
  }

  get isWideFirst(): boolean {
    return this.signs[1] === '';
  }

  /** The characters up to a cell. */
  * characters(end: number): Generator<{ readonly sign: string; readonly look: Look; readonly width: number }> {
    this.open(end);
    for (let x = 0; x < end; x += 1) if (this.signs[x] !== '') yield { sign: this.signs[x]!, look: this.looks[x]!, width: this.signs[x + 1] === '' ? 2 : 1 };
  }

  erase(from: number, to: number, look: Look): void {
    if (!look.isSeenEmpty && to >= this.length) {
      if (from >= this.length) return;
      if (from > 0) return this.cut(from);
      this.runs = [];
      this.length = 0;
      this.signs = [];
      this.looks = [];
      return;
    }
    this.open(to);
    for (let x = from; x < to; x += 1) this.put(x, NOTHING, look);
  }

  insert(x: number, count: number, look: Look, cols: number): void {
    this.open(cols);
    this.split(x, look);
    this.signs.splice(x, 0, ...Array<string>(count).fill(NOTHING));
    this.looks.splice(x, 0, ...Array<Look>(count).fill(look));
    this.length = this.signs.length;
    this.cut(cols);
  }

  remove(x: number, count: number, look: Look, cols: number): void {
    this.open(cols);
    this.split(x, look);
    this.split(x + count, look);
    this.signs.splice(x, count);
    this.looks.splice(x, count);
    for (let at = this.signs.length; at < cols; at += 1) {
      this.signs.push(NOTHING);
      this.looks.push(look);
    }
    this.length = this.signs.length;
  }

  cut(cols: number): void {
    if (this.length <= cols) return;
    this.open(0);
    if (this.signs[cols] === '') this.signs[cols - 1] = NOTHING;
    this.signs.length = cols;
    this.looks.length = cols;
    this.length = cols;
  }

  /** What writes it, from a plain look to a plain look, and how many cells that fills: all of them when the next line goes on with it. */
  text(cols: number, next?: Row): { readonly text: string; readonly cells: number } {
    let text = '';
    let now = PLAIN;
    const doesGoOn = next?.isWrapped === true;
    // A wide character that had no room any more has left the last cell empty.
    const full = doesGoOn && next.isWideFirst && this.end < cols ? cols - 1 : cols;
    if (this.runs && (!doesGoOn || this.length === full)) {
      for (const run of this.runs) {
        text += change(now, run.look) + run.text;
        now = run.look;
      }
      return { text: text + change(now, PLAIN), cells: this.length };
    }
    this.open(doesGoOn ? cols : 0);
    let end = doesGoOn ? full : this.signs.length;
    // With a color up to the end of the line, in which nothing is written: that stays so when the line is broken anew.
    let color: Look | undefined;
    if (!doesGoOn) {
      const last = this.looks[end - 1];
      if (end === cols && last && ONLY_BEHIND.test(last.codes) && !last.link) color = last;
      while (end > 0 && this.signs[end - 1] === NOTHING && (color ? this.looks[end - 1] === color : !this.looks[end - 1]!.isSeenEmpty)) end -= 1;
      if (end === cols) color = undefined;
    }
    for (let x = 0; x < end; x += 1) {
      const sign = this.signs[x]!;
      if (sign === '') continue;
      const look = this.looks[x]!;
      if (look !== now) {
        text += change(now, look);
        now = look;
      }
      text += sign === NOTHING ? ' ' : sign;
    }
    if (color) {
      text += `${change(now, color)}\x1b[K`;
      now = color;
    }
    return { text: text + change(now, PLAIN), cells: end };
  }

  private put(x: number, sign: string, look: Look): void {
    this.split(x, look);
    this.split(x + 1, look);
    this.signs[x] = sign;
    this.looks[x] = look;
  }

  /** Half of a wide character is none: both halves are empty when something begins or ends between them. */
  private split(x: number, look: Look): void {
    if (x === 0 || this.signs[x] !== '') return;
    this.signs[x - 1] = NOTHING;
    this.signs[x] = NOTHING;
    this.looks[x - 1] = look;
    this.looks[x] = look;
  }

  /** From now on cell by cell, with at least so many. */
  private open(cells: number): void {
    for (const { text, look } of this.runs ?? []) {
      for (const sign of text) {
        this.signs.push(sign);
        this.looks.push(look);
      }
    }
    this.runs = undefined;
    while (this.signs.length < cells) {
      this.signs.push(NOTHING);
      this.looks.push(PLAIN);
    }
    this.length = this.signs.length;
  }
}

/** Lines that belong together, broken at another width. */
const breakAnew = (rows: readonly Row[], from: number, to: number): Row[] => {
  let row = new Row();
  row.isWrapped = rows[0]!.isWrapped;
  const anew = [row];
  let filled = 0;
  rows.forEach((old, at) => {
    const next = rows[at + 1];
    // A wide character that had no room any more has left the last cell empty.
    const end = !next ? old.end : next.isWideFirst && old.end < from ? from - 1 : from;
    for (const { sign, look, width } of old.characters(end)) {
      if (filled + width > to) {
        row = new Row();
        row.isWrapped = true;
        anew.push(row);
        filled = 0;
      }
      row.set(filled, sign, look, width);
      filled += width;
    }
  });
  return anew;
};

/** One of the two screens. */
interface Screen {
  rows: Row[];
  /** As many as there are columns when a line is full: the next character goes into the next line. */
  x: number;
  y: number;
  /** The part that scrolls. */
  top: number;
  bottom: number;
  saved: { x: number; y: number; codes: Codes; charset: string };
  /** Where a tab goes, when that was changed. */
  tabs?: Set<number> | undefined;
}

/** A line that has left the screen at its top. */
interface LineAbove {
  readonly text: string;
  readonly isWrapped: boolean;
  /** The next line goes on with it, so it fills the whole width. */
  readonly doesGoOn: boolean;
  /** How wide the screen was. */
  readonly cols: number;
}

export class TerminalScreen {
  private cols: number;
  private rows: number;
  /** Of these, the first `gone` ones count no more. */
  private above: LineAbove[] = [];
  private gone = 0;
  private aboveChars = 0;
  private normal: Screen;
  /** The other screen, while a program uses it. */
  private other: Screen | undefined;
  private codes: Codes = NO_CODES;
  private link = '';
  private look = PLAIN;
  private looks = new Map<string, Look>();
  private charset = 'B';
  private modes = new Map<number, boolean>();
  private isInserting = false;
  private isCountedFromTop = false;
  private cursorShape = '';
  private lastSign = '';
  private breaksAtEnd: boolean;

  /** @param mostChars of the lines above the screen @param startsBreaking a new line begins at the left by itself, as without a real terminal */
  constructor(size: { readonly cols: number; readonly rows: number }, private readonly mostChars: number, private readonly startsBreaking = false) {
    this.breaksAtEnd = startsBreaking;
    this.cols = Math.max(2, size.cols);
    this.rows = Math.max(1, size.rows);
    this.normal = this.emptyScreen();
  }

  /** Takes in output. The answer is how much of it: a sequence that isn't whole yet is left. */
  take(text: string): number {
    let at = 0;
    while (at < text.length) {
      CONTROL.lastIndex = at;
      let end = CONTROL.exec(text)?.index ?? text.length;
      // Half a character.
      const last = end === text.length && end > at ? text.charCodeAt(end - 1) : 0;
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      if (end > at) this.print(text.slice(at, end));
      at = end;
      if (at === text.length || (last >= 0xd800 && last <= 0xdbff)) break;
      if (text[at] !== '\x1b') {
        this.control(text[at]!);
        at += 1;
        continue;
      }
      SEQUENCE.lastIndex = at;
      const found = SEQUENCE.exec(text);
      if (found) {
        const [all, prefix, params, between, final, link, before = '', single] = found;
        if (link !== undefined) this.setLink(link);
        else if (final !== undefined) this.sequence(prefix!, params!, between!, final);
        else if (single !== undefined) this.escape(before, single);
        at += all.length;
      } else {
        UNFINISHED.lastIndex = at;
        if (UNFINISHED.test(text)) break;
        at += 1;
      }
      this.lastSign = '';
    }
    return at;
  }

  resize(cols: number, rows: number): void {
    const toCols = Math.max(2, cols);
    const toRows = Math.max(1, rows);
    if (toCols === this.cols && toRows === this.rows) return;
    this.changeRows(this.normal, toRows);
    if (this.other) this.changeRows(this.other, toRows);
    this.rows = toRows;
    if (toCols !== this.cols) {
      this.changeCols(toCols);
      for (const row of this.other?.rows ?? []) row.cut(toCols);
      this.cols = toCols;
    }
    for (const screen of this.other ? [this.normal, this.other] : [this.normal]) {
      screen.top = 0;
      screen.bottom = toRows - 1;
      screen.x = Math.min(screen.x, toCols - 1);
      screen.saved.x = Math.min(screen.saved.x, toCols - 1);
      const { tabs } = screen;
      if (tabs) for (let tab = Math.max(0, ...[...tabs].filter((x) => x < toCols)); tab < toCols; tab += 8) tabs.add(tab);
    }
  }

  /** What brings an empty terminal of this size to where this one is. */
  text(): string {
    let out = '';
    let before: Omit<LineAbove, 'cols'> | undefined;
    const line = (now: Omit<LineAbove, 'cols'>): void => {
      // It only comes to the next line by itself when something is written there.
      const goesOn = before?.doesGoOn === true && now.isWrapped && !WITHOUT_TEXT.test(now.text);
      out += `${before === undefined || goesOn ? '' : '\r\n'}${now.text}`;
      // A line that begins by itself takes the color that is behind the text at that moment, for its whole width.
      if (goesOn && !now.doesGoOn && now.text.includes('\x1b') && !now.text.includes('\x1b[K')) out += '\x1b[K';
      before = now;
    };
    for (let at = this.gone; at < this.above.length; at += 1) line(this.above[at]!);
    const { normal, other } = this;
    const { rows, saved } = normal;
    const isSaved = saved.x !== 0 || saved.y > 0 || saved.codes.size > 0 || saved.charset !== 'B';
    let last = rows.length - 1;
    // Without lines above, what is empty below isn't needed for the screen to be at its place.
    if (before === undefined) {
      const needed = Math.max(other ? 0 : normal.y, isSaved ? saved.y : 0);
      while (last > needed && rows[last]!.text(this.cols).text === '') last -= 1;
    }
    let cells = 0;
    for (let y = 0; y <= last; y += 1) {
      const next = y < last ? rows[y + 1]! : undefined;
      const row = rows[y]!.text(this.cols, next);
      line({ text: row.text, isWrapped: rows[y]!.isWrapped, doesGoOn: next?.isWrapped === true });
      cells = row.cells;
    }
    out += this.restOf(normal, { x: cells, y: last }, isSaved, other === undefined);
    if (other) {
      out += '\x1b[?1047h';
      other.rows.forEach((row, y) => {
        const { text } = row.text(this.cols);
        if (text) out += `\x1b[${y + 1};1H${text}`;
      });
      const { saved: kept } = other;
      out += this.restOf(other, undefined, kept.x !== 0 || kept.y > 0 || kept.codes.size > 0 || kept.charset !== 'B', true);
    }
    out += change(PLAIN, this.look);
    if (this.charset !== 'B') out += `\x1b(${this.charset}`;
    for (const [mode, isOn] of this.modes) out += `\x1b[?${mode}${isOn ? 'h' : 'l'}`;
    if (this.breaksAtEnd !== this.startsBreaking) out += `\x1b[20${this.breaksAtEnd ? 'h' : 'l'}`;
    if (this.isInserting) out += '\x1b[4h';
    if (this.cursorShape) out += `\x1b[${this.cursorShape} q`;
    return out;
  }

  /** What a screen has besides its text, with the cursor at `at`, or anywhere when that isn't said. */
  private restOf(screen: Screen, at: { readonly x: number; readonly y: number } | undefined, isSaved: boolean, isInUse: boolean): string {
    let out = '';
    let now = at;
    const isPartOnly = screen.top !== 0 || screen.bottom !== this.rows - 1;
    const go = (x: number, y: number, from = 0): void => {
      if (now?.x === x && now.y === y) return;
      // At the end of a full line it only gets by writing there: the next character goes into the next line.
      const last = x < this.cols ? { x, text: '' } : screen.rows[y]!.textAt(this.cols - 1);
      // From where it is, so that it is right in a window of another height too. But then it stays inside the part that scrolls.
      if (now && !isPartOnly) out += `${now.y === y ? '' : `\x1b[${Math.abs(now.y - y)}${now.y > y ? 'A' : 'B'}`}\x1b[${last.x + 1}G`;
      else out += `\x1b[${y - from + 1};${last.x + 1}H`;
      out += last.text;
      now = { x, y };
    };
    if (screen.tabs) {
      out += '\x1b[3g';
      for (const tab of screen.tabs) out += `\x1b[${tab + 1}G\x1bH`;
      now = undefined;
    }
    if (isPartOnly) {
      out += `\x1b[${screen.top + 1};${screen.bottom + 1}r`;
      now = undefined;
    }
    if (isSaved) {
      const { x, y, codes, charset } = screen.saved;
      const look = this.lookOf(codes, '');
      go(x, Math.max(0, y));
      out += `${change(PLAIN, look)}${charset === 'B' ? '' : `\x1b(${charset}`}\x1b7${charset === 'B' ? '' : '\x1b(B'}${change(look, PLAIN)}`;
    }
    if (!isInUse) return out;
    if (this.isCountedFromTop) {
      out += '\x1b[?6h';
      now = undefined;
    }
    go(screen.x, screen.y, this.isCountedFromTop ? screen.top : 0);
    return out;
  }

  private get screen(): Screen {
    return this.other ?? this.normal;
  }

  private emptyScreen(look = PLAIN): Screen {
    return {
      rows: Array.from({ length: this.rows }, () => this.emptyRow(look)),
      x: 0, y: 0, top: 0, bottom: this.rows - 1,
      saved: { x: 0, y: 0, codes: NO_CODES, charset: 'B' },
    };
  }

  private emptyRow(look = this.emptyLook()): Row {
    const row = new Row();
    if (look.isSeenEmpty) row.erase(0, this.cols, look);
    return row;
  }

  /** What is emptied gets the color behind the text. */
  private emptyLook(): Look {
    const behind = this.codes.get('behind');
    return behind === undefined ? PLAIN : this.lookOf(new Map([['behind', behind]]), '');
  }

  private lookOf(codes: Codes, link: string): Look {
    if (codes.size === 0 && link === '') return PLAIN;
    const said = [...codes.values()].join(';');
    const key = `${said} ${link}`;
    let look = this.looks.get(key);
    if (!look) {
      if (this.looks.size > 2000) this.looks.clear();
      look = { codes: said, link, isSeenEmpty: link !== '' || SEEN_EMPTY.some((kind) => codes.has(kind)) };
      this.looks.set(key, look);
    }
    return look;
  }

  private print(text: string): void {
    const { screen, cols } = this;
    const doesWrap = this.modes.get(7) !== false;
    if (!this.isInserting && doesWrap && this.charset !== '0' && !NOT_PLAIN.test(text)) {
      for (let at = 0; at < text.length;) {
        if (screen.x >= cols) this.wrap();
        const part = text.slice(at, at + cols - screen.x);
        screen.rows[screen.y]!.write(screen.x, part, this.look);
        screen.x += part.length;
        at += part.length;
      }
      this.lastSign = text.at(-1)!;
      return;
    }
    for (const one of text) {
      const box = this.charset === '0' ? BOX_LETTERS.indexOf(one) : -1;
      const sign = box >= 0 ? BOX_SIGNS[box]! : one;
      const width = widthOf(sign, sign.codePointAt(0)!);
      if (width === 0) {
        if (screen.x > 0) screen.rows[screen.y]!.join(screen.x, sign);
        continue;
      }
      if (screen.x + width > cols) {
        if (doesWrap) {
          this.wrap();
        } else {
          screen.x = cols - 1;
          if (width === 2) continue;
        }
      }
      const row = screen.rows[screen.y]!;
      if (this.isInserting) row.insert(screen.x, width, this.look, cols);
      row.set(screen.x, sign, this.look, width);
      screen.x += width;
      this.lastSign = sign;
    }
  }

  private wrap(): void {
    const { screen } = this;
    // There was one cell left, and the character is wide.
    if (screen.x < this.cols) screen.rows[screen.y]!.erase(screen.x, this.cols, this.look);
    screen.x = 0;
    if (screen.y === screen.bottom) {
      this.scroll(true);
    } else {
      screen.y = Math.min(screen.y + 1, this.rows - 1);
      screen.rows[screen.y]!.isWrapped = true;
    }
  }

  private control(sign: string): void {
    const { screen } = this;
    this.lastSign = '';
    if (sign === '\n') {
      if (this.breaksAtEnd) screen.x = 0;
      if (screen.y === screen.bottom) {
        this.scroll(false);
      } else if (screen.y < this.rows - 1) {
        screen.y += 1;
        screen.rows[screen.y]!.isWrapped = false;
      }
      screen.x = Math.min(screen.x, this.cols - 1);
    } else if (sign === '\r') {
      screen.x = 0;
    } else if (sign === '\b') {
      if (!this.modes.get(45)) this.keepInside();
      if (screen.x > 0) {
        screen.x -= 1;
      } else if (this.modes.get(45) && screen.y > screen.top && screen.y <= screen.bottom && screen.rows[screen.y]!.isWrapped) {
        screen.rows[screen.y]!.isWrapped = false;
        screen.y -= 1;
        screen.x = this.cols - 1;
      }
    } else if (sign === '\t' && screen.x < this.cols) {
      this.tab(1);
    }
  }

  /** The part that scrolls goes up by one line, and the line at its top goes above the screen when it begins there. */
  private scroll(isWrapped: boolean): void {
    const { screen } = this;
    const [first] = screen.rows.splice(screen.top, 1);
    const row = this.emptyRow();
    row.isWrapped = isWrapped;
    screen.rows.splice(screen.bottom, 0, row);
    if (screen.top !== 0 || this.other || !first) return;
    // The saved place goes up with its line, as long as none has to go for the new one.
    if (this.above.length - this.gone < MOST_ABOVE) screen.saved.y -= 1;
    this.keepAbove(first, screen.rows[0]!);
  }

  private keepAbove(row: Row, next: Row): void {
    const { cols } = this;
    const { text } = row.text(cols, next);
    this.above.push({ text, isWrapped: row.isWrapped, doesGoOn: next.isWrapped, cols });
    this.aboveChars += text.length;
    while (this.above.length - this.gone > MOST_ABOVE || (this.aboveChars > this.mostChars && this.above.length > this.gone)) {
      this.aboveChars -= this.above[this.gone]!.text.length;
      this.gone += 1;
    }
    if (this.gone < 64 || this.gone * 2 < this.above.length) return;
    this.above = this.above.slice(this.gone);
    this.gone = 0;
  }

  /** The last line above, as it was written. */
  private lineAbove(): { readonly row: Row; readonly cols: number } | undefined {
    if (this.above.length === this.gone) return undefined;
    const { text, isWrapped, cols } = this.above.pop()!;
    this.aboveChars -= text.length;
    const read = new TerminalScreen({ cols, rows: 1 }, 0);
    read.take(text);
    const row = read.normal.rows[0]!;
    row.isWrapped = isWrapped;
    return { row, cols };
  }

  /** The last line above, at the width of now. */
  private takeFromAbove(): Row | undefined {
    let last = this.lineAbove();
    if (!last || last.cols === this.cols) return last?.row;
    const rows = [last.row];
    const { cols } = last;
    while (last?.row.isWrapped && last.cols === cols) {
      last = this.lineAbove();
      if (last) rows.unshift(last.row);
    }
    const anew = breakAnew(rows, cols, this.cols);
    anew.slice(0, -1).forEach((row, at) => this.keepAbove(row, anew[at + 1]!));
    return anew.at(-1);
  }

  private changeRows(screen: Screen, rows: number): void {
    const isNormal = screen === this.normal;
    while (screen.rows.length > rows) {
      if (screen.rows.length > screen.y + 1) {
        screen.rows.pop();
        continue;
      }
      const first = screen.rows.shift()!;
      if (isNormal) this.keepAbove(first, screen.rows[0]!);
      screen.y -= 1;
      screen.saved.y -= 1;
    }
    while (screen.rows.length < rows) {
      const row = isNormal && screen.y === screen.rows.length - 1 ? this.takeFromAbove() : undefined;
      if (row) {
        screen.rows.unshift(row);
        screen.y += 1;
        screen.saved.y += 1;
      } else {
        screen.rows.push(this.emptyRow(PLAIN));
      }
    }
  }

  /** The lines of the normal screen are broken anew. Those with the cursor are left to the program, as the terminal of the web app does. */
  private changeCols(to: number): void {
    const { normal, cols: from } = this;
    const lines = [...normal.rows];
    /** So many of them are above the screen. */
    let over = 0;
    for (let first = lines[0]!; first.isWrapped; first = lines[0]!) {
      const more = this.lineAbove();
      if (!more) break;
      lines.unshift(more.row);
      over += 1;
    }
    let { y } = normal;
    let savedY = normal.saved.y;
    const cursor = over + y;
    let fewer = 0;
    for (let end = lines.length; end > 0;) {
      let start = end - 1;
      while (start > 0 && lines[start]!.isWrapped) start -= 1;
      const old = lines.slice(start, end);
      const at = to > from ? cursor : over + y;
      const isBroken = to > from ? old.length > 1 : old.length > 1 || old[0]!.end > to;
      if (isBroken && (at < start || at >= end)) {
        const anew = breakAnew(old, from, to);
        lines.splice(start, old.length, ...anew);
        fewer += Math.max(0, old.length - anew.length);
        for (let more = anew.length - old.length; more > 0; more -= 1) {
          if (over === 0 && this.above.length === this.gone && y < this.rows - 1) {
            lines.pop();
            y += 1;
            savedY += 1;
          } else {
            over += 1;
          }
        }
      }
      end = start;
    }
    this.cols = to;
    // What takes fewer lines leaves room for those above.
    for (; fewer > 0; fewer -= 1) {
      const row = over > 0 ? undefined : this.takeFromAbove();
      if (over > 0) {
        over -= 1;
      } else if (row) {
        lines.unshift(row);
      } else {
        y = Math.max(0, y - 1);
        savedY -= 1;
        lines.push(new Row());
      }
    }
    for (const row of lines) row.cut(to);
    normal.rows = lines.splice(over);
    lines.forEach((row, at) => this.keepAbove(row, lines[at + 1] ?? normal.rows[0]!));
    normal.y = y;
    normal.saved.y = Math.min(savedY, this.rows - 1);
  }

  private keepInside(): void {
    const { screen } = this;
    screen.x = within(screen.x, 0, this.cols - 1);
    screen.y = this.isCountedFromTop ? within(screen.y, screen.top, screen.bottom) : within(screen.y, 0, this.rows - 1);
  }

  private place(x: number, y: number): void {
    const { screen } = this;
    screen.x = x;
    screen.y = this.isCountedFromTop ? screen.top + y : y;
    this.keepInside();
  }

  private move(x: number, y: number): void {
    const { screen } = this;
    this.keepInside();
    this.place(screen.x + x, screen.y + y);
  }

  private up(count: number): void {
    const room = this.screen.y - this.screen.top;
    this.move(0, -(room >= 0 ? Math.min(room, count) : count));
  }

  private down(count: number): void {
    const room = this.screen.bottom - this.screen.y;
    this.move(0, room >= 0 ? Math.min(room, count) : count);
  }

  private tab(count: number): void {
    const { screen, cols } = this;
    const isStop = (x: number): boolean => screen.tabs?.has(x) ?? x % 8 === 0;
    const step = Math.sign(count);
    for (let left = Math.min(Math.abs(count), cols); left > 0; left -= 1) {
      do screen.x += step; while (screen.x > 0 && screen.x < cols && !isStop(screen.x));
      screen.x = within(screen.x, 0, cols - 1);
    }
  }

  private isInPart(): boolean {
    return this.screen.y >= this.screen.top && this.screen.y <= this.screen.bottom;
  }

  /** Takes lines out of the part that scrolls and puts empty ones in. */
  private shift(from: number, count: number, isDown: boolean, look?: Look): void {
    const { screen } = this;
    for (let left = Math.min(count, this.rows); left > 0; left -= 1) {
      screen.rows.splice(isDown ? screen.bottom : from, 1);
      screen.rows.splice(isDown ? from : screen.bottom, 0, this.emptyRow(look));
    }
  }

  private eraseRows(from: number, to: number): void {
    for (const row of this.screen.rows.slice(from, to)) {
      row.erase(0, this.cols, this.emptyLook());
      row.isWrapped = false;
    }
  }

  private sequence(prefix: string, params: string, between: string, final: string): void {
    if (between) {
      if (between === ' ' && final === 'q') {
        this.cursorShape = number(params) === 0 ? '' : String(number(params));
      } else if (between === '!' && final === 'p') {
        this.startAnew();
      } else if ((between === ' ' && (final === '@' || final === 'A')) || (between === '\'' && (final === '}' || final === '~'))) {
        this.shiftColumns(between === ' ' ? 0 : this.screen.x, steps(params), final === '@' || final === '~');
      }
      return;
    }
    if (prefix === '?' && (final === 'h' || final === 'l')) {
      for (const mode of params.split(';')) this.setMode(number(mode), final === 'h');
      return;
    }
    if (prefix && (prefix !== '?' || (final !== 'J' && final !== 'K'))) return;
    const { screen, cols } = this;
    const [first, second] = params.split(';');
    const count = steps(first);
    switch (final) {
      case 'A': return this.up(count);
      case 'B': return this.down(count);
      case 'C': case 'a': return this.move(count, 0);
      case 'D': return this.move(-count, 0);
      case 'E': this.down(count); screen.x = 0; return;
      case 'F': this.up(count); screen.x = 0; return;
      case 'G': case '`':
        screen.x = count - 1;
        return this.place(screen.x, screen.y);
      case 'H': case 'f': return this.place(steps(second) - 1, count - 1);
      case 'd': return this.place(screen.x, count - 1);
      case 'e': return this.move(0, count);
      case 'I': if (screen.x < cols) this.tab(count); return;
      case 'Z': if (screen.x < cols) this.tab(-count); return;
      case 'J': return this.eraseScreen(number(first));
      case 'K': return this.eraseLine(number(first));
      case 'L': case 'M':
        this.keepInside();
        if (!this.isInPart()) return;
        this.shift(screen.y, count, final === 'L');
        screen.x = 0;
        return;
      case 'S': return this.shift(screen.top, count, false);
      case 'T': return this.shift(screen.top, count, true, PLAIN);
      case '@':
        this.keepInside();
        return screen.rows[screen.y]!.insert(screen.x, Math.min(count, cols - screen.x), this.emptyLook(), cols);
      case 'P':
        this.keepInside();
        return screen.rows[screen.y]!.remove(screen.x, Math.min(count, cols - screen.x), this.emptyLook(), cols);
      case 'X':
        this.keepInside();
        return screen.rows[screen.y]!.erase(screen.x, Math.min(screen.x + count, cols), this.emptyLook());
      case 'b': if (this.lastSign) this.print(this.lastSign.repeat(Math.min(count, cols * this.rows))); return;
      case 'g':
        if (number(first) === 3) screen.tabs = new Set();
        else if (number(first) === 0) this.changeTabs().delete(screen.x);
        return;
      case 'h': case 'l':
        for (const mode of params.split(';')) {
          if (number(mode) === 4) this.isInserting = final === 'h';
          else if (number(mode) === 20) this.breaksAtEnd = final === 'h';
        }
        return;
      case 'm': return this.setLook(params);
      case 'r': {
        const bottom = number(second) === 0 || number(second) > this.rows ? this.rows : number(second);
        if (bottom <= count) return;
        screen.top = count - 1;
        screen.bottom = bottom - 1;
        return this.place(0, 0);
      }
      case 's': return this.save();
      case 'u': return this.restore();
    }
  }

  private escape(before: string, final: string): void {
    const { screen } = this;
    if (before === '(' || before === '%') {
      this.charset = before === '(' ? final : 'B';
      return;
    }
    if (before === '#' && final === '8') {
      this.place(0, 0);
      for (const row of screen.rows) {
        row.erase(0, this.cols, PLAIN);
        row.write(0, 'E'.repeat(this.cols), this.look);
        row.isWrapped = false;
      }
      return;
    }
    if (before) return;
    switch (final) {
      case '7': return this.save();
      case '8': return this.restore();
      case 'E': case 'D':
        if (final === 'E') screen.x = 0;
        this.keepInside();
        if (screen.y === screen.bottom) this.scroll(false);
        else screen.y = Math.min(screen.y + 1, this.rows - 1);
        return;
      case 'H': this.changeTabs().add(screen.x); return;
      case 'M':
        this.keepInside();
        if (screen.y === screen.top) this.shift(screen.top, 1, true);
        else screen.y -= 1;
        return this.keepInside();
      case '=': case '>': return this.setMode(66, final === '=');
      case 'c':
        this.startAnew();
        this.modes.clear();
        this.above = [];
        this.gone = 0;
        this.aboveChars = 0;
        this.other = undefined;
        this.normal = this.emptyScreen();
        return;
    }
  }

  /** The programs' settings are as in a new terminal. */
  private startAnew(): void {
    const { screen } = this;
    screen.top = 0;
    screen.bottom = this.rows - 1;
    screen.saved = { x: 0, y: 0, codes: NO_CODES, charset: 'B' };
    this.codes = NO_CODES;
    this.setLink('');
    this.charset = 'B';
    this.isInserting = false;
    this.isCountedFromTop = false;
    this.cursorShape = '';
    this.modes = new Map([...this.modes].filter(([mode]) => mode === BLINKS || MOUSE.flat().includes(mode)));
  }

  private setMode(mode: number, isOn: boolean): void {
    if (MODES.has(mode)) {
      for (const one of MOUSE.find((either) => either.includes(mode)) ?? [mode]) this.modes.delete(one);
      // A new cursor of the app blinks, which a program can't know.
      if (isOn !== ON_FROM_THE_START.has(mode) || mode === BLINKS) this.modes.set(mode, isOn);
    } else if (mode === 6) {
      this.isCountedFromTop = isOn;
      this.place(0, 0);
    } else if (mode === 1048) {
      if (isOn) this.save();
      else this.restore();
    } else if (mode === 1049 || mode === 1047 || mode === 47) {
      if (isOn) {
        if (mode === 1049) this.save();
        if (this.other) return;
        const { x, y } = this.normal;
        this.other = { ...this.emptyScreen(this.emptyLook()), x, y };
      } else {
        if (this.other) {
          const { x, y } = this.other;
          this.other = undefined;
          Object.assign(this.normal, { x, y });
        }
        if (mode === 1049) this.restore();
      }
    }
  }

  private save(): void {
    const { x, y } = this.screen;
    this.screen.saved = { x, y, codes: this.codes, charset: this.charset };
  }

  private restore(): void {
    const { screen } = this;
    const { x, y, codes, charset } = screen.saved;
    screen.x = x;
    screen.y = Math.max(0, y);
    this.codes = codes;
    this.charset = charset;
    this.look = this.lookOf(codes, this.link);
    this.keepInside();
  }

  private changeTabs(): Set<number> {
    return this.screen.tabs ??= new Set(Array.from({ length: Math.ceil(this.cols / 8) }, (_, at) => at * 8));
  }

  private eraseScreen(what: number): void {
    const { screen, rows } = this;
    screen.x = within(screen.x, 0, this.cols);
    if (what === 0) {
      this.eraseLine(0);
      this.eraseRows(screen.y + 1, rows);
    } else if (what === 1) {
      this.eraseLine(1);
      screen.rows[screen.y]!.isWrapped = false;
      const next = screen.rows[screen.y + 1];
      if (next && screen.x + 1 >= this.cols) next.isWrapped = false;
      this.eraseRows(0, screen.y);
    } else if (what === 2) {
      this.eraseRows(0, rows);
    } else if (what === 3 && !this.other) {
      this.above = [];
      this.gone = 0;
      this.aboveChars = 0;
    }
  }

  private eraseLine(what: number): void {
    const { screen, cols } = this;
    const row = screen.rows[screen.y]!;
    if (what > 2) return;
    row.erase(what === 0 ? screen.x : 0, what === 1 ? Math.min(screen.x + 1, cols) : cols, this.emptyLook());
    if (what === 2 || (what === 0 && screen.x === 0)) row.isWrapped = false;
  }

  private shiftColumns(x: number, count: number, isLeft: boolean): void {
    const { screen, cols } = this;
    if (!this.isInPart() || x >= cols) return;
    for (const row of screen.rows.slice(screen.top, screen.bottom + 1)) {
      row[isLeft ? 'remove' : 'insert'](x, Math.min(count, cols - x), this.emptyLook(), cols);
      row.isWrapped = false;
    }
  }

  private setLink(link: string): void {
    // It ends without an address.
    this.link = /^[^;]*;./.test(link) ? link : '';
    this.look = this.lookOf(this.codes, this.link);
  }

  private setLook(params: string): void {
    const codes = new Map(this.codes);
    const parts = params.split(';');
    const set = (kind: string, code: string): void => {
      codes.delete(kind);
      codes.set(kind, code);
    };
    for (let at = 0; at < parts.length; at += 1) {
      const [head, ...details] = parts[at]!.split(':');
      const code = number(head);
      const color = COLORS[code];
      if (code === 0) {
        codes.clear();
      } else if (color) {
        // Said with ":" it is in one part, and can name a color space before the three values. Otherwise it is in the parts that follow.
        let values = details[0] === '2' && details.length > 4 ? ['2', ...details.slice(2)] : details;
        if (details.length === 0) {
          const size = parts[at + 1] === '2' ? 4 : 2;
          values = parts.slice(at + 1, at + 1 + size);
          at += size;
        }
        if (values[0] === '5') set(color, `${code};5;${number(values[1])}`);
        else if (values[0] === '2') set(color, `${code};2;${number(values[1])};${number(values[2])};${number(values[3])}`);
      } else if (code === 4 && details[0] !== undefined) {
        const kind = number(details[0]);
        if (kind === 0) codes.delete('underline');
        else set('underline', kind > 5 ? '4' : `4:${kind}`);
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        set('text', String(code));
      } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
        set('behind', String(code));
      } else {
        const on = ON[code];
        if (on) set(...on);
        for (const kind of OFF[code] ?? []) codes.delete(kind);
      }
    }
    this.codes = codes.size === 0 ? NO_CODES : codes;
    this.look = this.lookOf(this.codes, this.link);
  }
}
