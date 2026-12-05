import { requireDefined } from '@goodvibes/engine/platform/platform/utils';
import { createEmptyLine, createEmptyCell } from '@goodvibes/engine/platform/platform/types/grid';
import type { Line, Cell } from '@goodvibes/engine/platform/platform/types';

const CELL_KEYS: readonly (keyof Cell)[] = ['char', 'fg', 'bg', 'bold', 'dim', 'underline', 'italic', 'strikethrough', 'link'];

/**
 * TerminalBuffer - Represents a 2D grid of styled cells.
 * Tracks a per-row dirty bitmap so the diff engine can skip rows that were
 * never written in the current frame.
 */
export class TerminalBuffer {
  public cells: Line[];
  /** dirtyRows[y] is true if row y was written since the last reset(). */
  public dirtyRows: boolean[];
  /** Copy-on-write flags: sharedRows[y] is true when cells[y] aliases another buffer's row. */
  private sharedRows: boolean[];

  constructor(public width: number, public height: number) {
    this.cells = Array.from({ length: height }, () => createEmptyLine(width));
    this.dirtyRows = new Array(height).fill(false);
    this.sharedRows = new Array(height).fill(false);
  }

  private ensureOwnRow(y: number): Line {
    const row = requireDefined(this.cells[y]);
    if (!this.sharedRows[y]) return row;
    const cloned = row.map((cell) => ({ ...cell }));
    this.cells[y] = cloned;
    this.sharedRows[y] = false;
    return cloned;
  }

  public setCell(x: number, y: number, cell: Partial<Cell>): void {
    if (y >= 0 && y < this.height && x >= 0 && x < this.width) {
      // No-op guard: skip the dirty mark and allocation if every field in `cell`
      // already matches the current cell value (idempotent write).
      const current = requireDefined(this.cells[y])[x]!;
      let changed = false;
      for (const key of CELL_KEYS) {
        if (Object.prototype.hasOwnProperty.call(cell, key) && cell[key] !== current[key]) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      const ownRow = this.ensureOwnRow(y);
      ownRow[x] = { ...current, ...cell };
      this.dirtyRows[y] = true;
    }
  }

  public getCell(x: number, y: number): Cell | undefined {
    return this.cells[y]?.[x];
  }

  public blitLine(row: number, line: Line): void {
    if (row >= 0 && row < this.height) {
      const current = this.cells[row]!;
      if (lineMatchesRow(current, line, this.width)) return;
      const next = createEmptyLine(this.width);
      const copyLen = Math.min(line.length, this.width);
      for (let x = 0; x < copyLen; x++) {
        next[x] = { ...line[x]! };
      }
      this.cells[row] = next;
      this.sharedRows[row] = false;
      this.dirtyRows[row] = true;
    }
  }

  public clone(): TerminalBuffer {
    const newBuf = new TerminalBuffer(this.width, this.height);
    newBuf.cells = this.cells.map(line => line.map(cell => ({ ...cell })));
    newBuf.dirtyRows = [...this.dirtyRows];
    return newBuf;
  }

  /**
   * Reset all cells in-place to empty, reusing this buffer instance.
   * When `source` matches dimensions, shares row references copy-on-write and
   * clones a row only on first mutation, avoiding O(width × height) allocations
   * every frame. Always clears the dirty bitmap.
   */
  public reset(width: number, height: number, source?: TerminalBuffer | null): void {
    if (source && source.width === width && source.height === height) {
      if (width !== this.width || height !== this.height) {
        this.width = width;
        this.height = height;
        this.cells = new Array<Line>(height);
        this.dirtyRows = new Array<boolean>(height).fill(false);
        this.sharedRows = new Array<boolean>(height).fill(true);
      }
      for (let y = 0; y < this.height; y++) {
        this.cells[y] = source.cells[y]!;
        this.sharedRows[y] = true;
        source.sharedRows[y] = true;
        this.dirtyRows[y] = false;
      }
      return;
    }
    if (width !== this.width || height !== this.height) {
      this.width = width;
      this.height = height;
      this.cells = Array.from({ length: height }, () => createEmptyLine(width));
      this.dirtyRows = new Array(height).fill(false);
      this.sharedRows = new Array(height).fill(false);
    } else {
      for (let y = 0; y < this.height; y++) {
        if (this.sharedRows[y]) {
          this.cells[y] = createEmptyLine(this.width);
          this.sharedRows[y] = false;
        } else {
          const row = this.cells[y]!;
          for (let x = 0; x < this.width; x++) {
            row[x] = createEmptyCell();
          }
        }
        this.dirtyRows[y] = false;
      }
    }
  }

  public clearDirty(): void {
    this.dirtyRows.fill(false);
  }
}

function isEmptyCell(cell: Cell): boolean {
  return (
    cell.char === ' '
    && cell.fg === ''
    && cell.bg === ''
    && !cell.bold
    && !cell.dim
    && !cell.underline
    && !cell.italic
    && !cell.strikethrough
    && (cell.link ?? '') === ''
  );
}

function cellsEqual(a: Cell, b: Cell): boolean {
  return (
    a.char === b.char
    && a.fg === b.fg
    && a.bg === b.bg
    && a.bold === b.bold
    && a.dim === b.dim
    && a.underline === b.underline
    && a.italic === b.italic
    && a.strikethrough === b.strikethrough
    && (a.link ?? '') === (b.link ?? '')
  );
}

/** Compare `current` directly against incoming `line` (padded to `width` with empty cells) with zero allocations. */
function lineMatchesRow(current: Line, incoming: Line, width: number): boolean {
  const incomingLen = Math.min(incoming.length, width);
  for (let x = 0; x < incomingLen; x++) {
    const a = current[x];
    const b = incoming[x];
    if (!a || !b || !cellsEqual(a, b)) return false;
  }
  for (let x = incomingLen; x < width; x++) {
    const a = current[x];
    if (!a || !isEmptyCell(a)) return false;
  }
  return true;
}
