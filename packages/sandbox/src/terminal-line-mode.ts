/** Whether a terminal keeps a line until Enter, or hands over each key. */
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

/** Where `struct termios` has what is needed here, by the system's `termios.h`. */
const PLACES = process.platform === 'darwin'
  ? { flags: 24, keepsLine: 0x100, shows: 0x8, hasMore: 0x400, keys: 32, end: 0, erase: 3, eraseWord: 4, eraseLine: 5, showAgain: 6, stop: 10, asItIs: 14, atLeast: 16, within: 17, none: 0xff }
  : { flags: 12, keepsLine: 0x2, shows: 0x8, hasMore: 0x8000, keys: 17, end: 4, erase: 2, eraseWord: 14, eraseLine: 3, showAgain: 12, stop: 10, asItIs: 15, atLeast: 6, within: 5, none: 0 };
/** More than any system has. */
const TERMIOS_BYTES = 256;
const TCSANOW = 0;

/** The characters that correct a line, as the terminal has them now. Undefined for one that it doesn't have. */
export interface LineKeys {
  readonly end: string | undefined;
  readonly erase: string | undefined;
  readonly eraseWord: string | undefined;
  readonly eraseLine: string | undefined;
  readonly showAgain: string | undefined;
  /** The key after it is no such key. */
  readonly asItIs: string | undefined;
  /**
   * Ctrl+Z. While each key comes as it is typed this one does too: the program gives the terminal back before it stops
   * itself, and so before the shell is told and takes the terminal.
   */
  readonly stop: string | undefined;
}

export interface TerminalLine {
  readonly keys: LineKeys;
  /** Whether it shows what is typed. A program around the terminal may do that itself. */
  readonly shows: boolean;
  /** From now on each key comes as it is typed, and nothing of it is shown. Ctrl+C and Ctrl+S do what they always do. */
  take(): void;
  /** The terminal is as it was before. */
  giveBack(): void;
}

/** Undefined where that isn't a terminal, or the system has another way for it. */
export function terminalLine(fd: number): TerminalLine | undefined {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined;
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, {
        tcgetattr: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
        tcsetattr: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      });
      const before = Buffer.alloc(TERMIOS_BYTES);
      if (symbols.tcgetattr(fd, before) !== 0) return undefined;
      const flags = before.readUInt32LE(PLACES.flags);
      const own = Buffer.from(before);
      own.writeUInt32LE((flags & ~(PLACES.keepsLine | PLACES.shows | PLACES.hasMore)) >>> 0, PLACES.flags);
      own[PLACES.keys + PLACES.atLeast] = 1;
      own[PLACES.keys + PLACES.within] = 0;
      own[PLACES.keys + PLACES.stop] = PLACES.none;
      const key = (place: number): string | undefined => {
        const code = before[PLACES.keys + place]!;
        return code === PLACES.none ? undefined : String.fromCharCode(code);
      };
      return {
        keys: {
          end: key(PLACES.end),
          erase: key(PLACES.erase),
          eraseWord: key(PLACES.eraseWord),
          eraseLine: key(PLACES.eraseLine),
          showAgain: key(PLACES.showAgain),
          asItIs: key(PLACES.asItIs),
          stop: key(PLACES.stop),
        },
        shows: (flags & PLACES.shows) !== 0,
        take: () => void symbols.tcsetattr(fd, TCSANOW, own),
        giveBack: () => void symbols.tcsetattr(fd, TCSANOW, before),
      };
    } catch {
      // Not the library of this system.
    }
  }
  return undefined;
}
