import type { ApprovalRecord, AutonomyLevel, FleetNodeRecord, PermissionMode, QueuedMessageRecord } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import {
  composeLayers,
  DiffEngine,
  probeTermCaps,
  stringToLine,
  TerminalBuffer,
  type Line,
  type SurfaceLayer,
  type TerminalCapabilities,
} from './cell-grid.ts';
import { ComposerBuffer } from './composer.ts';
import { filterPickerItems, type PickerItem } from './palette.ts';
import {
  createTerminalLifecycle,
  TERM_ALT_ENTER,
  TERM_ALT_EXIT,
  TERM_CLEAR_VIEWPORT,
  TERM_CURSOR_SHOW,
  TERM_FOCUS_DISABLE,
  TERM_FOCUS_ENABLE,
  TERM_KEYBOARD_EXT_DISABLE,
  TERM_KEYBOARD_EXT_ENABLE,
  TERM_MOUSE_DISABLE,
  TERM_MOUSE_ENABLE,
  TERM_PASTE_DISABLE,
  TERM_PASTE_ENABLE,
  type TerminalLifecycleController,
} from './selection-clipboard.ts';
import { renderSplashAnsi, type SplashOptions } from './splash.ts';
import { ansiBold, ansiWrap, type TuiThemePalette } from './themes.ts';
import { fitDisplayWidth, getDisplayWidth, stripAnsi, truncateDisplay, wrapAnsiLineDetailed } from './width.ts';

export const SYNC_OUTPUT_START = '\x1b[?2026h';
export const SYNC_OUTPUT_END = '\x1b[?2026l';
export const ALT_SCREEN_ENTER = `${TERM_ALT_ENTER}${TERM_CLEAR_VIEWPORT}${TERM_KEYBOARD_EXT_ENABLE}${TERM_PASTE_ENABLE}${TERM_FOCUS_ENABLE}${TERM_MOUSE_ENABLE}`;
export const ALT_SCREEN_LEAVE = `${TERM_MOUSE_DISABLE}${TERM_FOCUS_DISABLE}${TERM_PASTE_DISABLE}${TERM_KEYBOARD_EXT_DISABLE}${TERM_CURSOR_SHOW}${TERM_ALT_EXIT}`;

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export type TerminalEvent =
  | { readonly kind: 'paste'; readonly text: string }
  | { readonly kind: 'mouse_wheel'; readonly direction: 'up' | 'down' }
  | {
      readonly kind: 'mouse_down' | 'mouse_drag' | 'mouse_up';
      readonly col: number; // 0-based terminal column
      readonly row: number; // 0-based terminal row
      readonly button: number; // 0=left, 1=middle, 2=right
      readonly shift?: boolean | undefined;
      readonly alt?: boolean | undefined;
      readonly ctrl?: boolean | undefined;
    }
  | {
      readonly kind: 'key';
      readonly name: string;
      readonly char?: string | undefined;
      readonly ctrl?: boolean | undefined;
      readonly alt?: boolean | undefined;
      readonly shift?: boolean | undefined;
    };

function isPrintableCodePoint(cp: number): boolean {
  return (
    Number.isInteger(cp)
    && cp >= 32
    && !(cp >= 0x7f && cp <= 0x9f)
    && cp <= 0x10ffff
    && !(cp >= 0xd800 && cp <= 0xdfff)
    && !(cp >= 0xe000 && cp <= 0xf8ff)
  );
}

function makeKeyEvent(
  name: string,
  opts?: { readonly char?: string | undefined; readonly ctrl?: boolean | undefined; readonly alt?: boolean | undefined; readonly shift?: boolean | undefined },
): Extract<TerminalEvent, { kind: 'key' }> {
  return {
    kind: 'key',
    name,
    ...(opts?.char !== undefined ? { char: opts.char } : {}),
    ...(opts?.ctrl ? { ctrl: true } : {}),
    ...(opts?.alt ? { alt: true } : {}),
    ...(opts?.shift ? { shift: true } : {}),
  };
}

function parseCsiModifierFlags(modToken: string | undefined): {
  readonly modValue: number;
  readonly eventType: string | undefined;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
  readonly capsLock: boolean;
} {
  const parts = (modToken && modToken.length > 0 ? modToken : '1').split(':');
  const modValue = Number.parseInt(parts[0] || '1', 10);
  const bits = Number.isFinite(modValue) && modValue > 0 ? modValue - 1 : 0;
  return {
    modValue: Number.isFinite(modValue) && modValue > 0 ? modValue : 1,
    eventType: parts[1],
    shift: (bits & 1) !== 0,
    alt: (bits & 2) !== 0,
    ctrl: (bits & 4) !== 0,
    capsLock: (bits & 64) !== 0,
  };
}

const KITTY_PUA_KEY_MAP: Readonly<Record<number, string>> = {
  57348: 'insert',
  57349: 'delete',
  57350: 'left',
  57351: 'right',
  57352: 'up',
  57353: 'down',
  57354: 'pageup',
  57355: 'pagedown',
  57356: 'home',
  57357: 'end',
  57364: 'f1',
  57365: 'f2',
  57366: 'f3',
  57367: 'f4',
  57368: 'f5',
  57369: 'f6',
  57370: 'f7',
  57371: 'f8',
  57372: 'f9',
  57373: 'f10',
  57374: 'f11',
  57375: 'f12',
  57414: 'return',
};

const TILDE_KEY_MAP: Readonly<Record<number, string>> = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end',
  11: 'f1',
  12: 'f2',
  13: 'f3',
  14: 'f4',
  15: 'f5',
  17: 'f6',
  18: 'f7',
  19: 'f8',
  20: 'f9',
  21: 'f10',
  23: 'f11',
  24: 'f12',
};

/**
 * Stateful raw-stdin ANSI sequence & bracketed-paste decoder.
 * Decodes legacy VT/xterm sequences, Kitty keyboard protocol (CSI-u), xterm
 * `modifyOtherKeys=2` (`CSI 27;mod;code~`), SGR mouse, and split chunk boundaries
 * (including lone trailing `\x1b` buffered until follow-up bytes or `flushEscape()`).
 */
const CONTROL_STRING_INTRODUCERS = new Set([']', 'P', '_', '^', 'X']);
const AMBIGUOUS_ESC_PREFIXES = new Set([']', 'P', '_', '^', 'X', '[', 'O']);

function decodeAltPrefixKey(ch: string): Extract<TerminalEvent, { kind: 'key' }> {
  const isUpper = ch >= 'A' && ch <= 'Z';
  return makeKeyEvent(isUpper ? ch.toLowerCase() : ch, { alt: true, shift: isUpper });
}

function looksLikeControlStringPayload(introducer: string, rest: string): boolean {
  if (introducer === 'P') {
    return /^(?:>\||[01][+$]r|tmux;|\$q|\+q)/.test(rest);
  }
  if (introducer === '_') {
    return /^(?:G[a-zA-Z]=|pi:)/.test(rest);
  }
  return false;
}

export class TerminalInputDecoder {
  private pending = '';
  private inPaste = false;
  private pasteBuf = '';

  hasPendingEscape(): boolean {
    if (this.inPaste || this.pending.length === 0) return false;
    if (this.pending === '\x1b') return true;
    if (this.pending.startsWith('\x1b') && this.pending.length >= 2) {
      const ch = this.pending[1]!;
      if (CONTROL_STRING_INTRODUCERS.has(ch)) return true;
      if (ch === '[') return true;
      if (this.pending.length === 2 && ch === 'O') return true;
    }
    return false;
  }

  /**
   * Flush a buffered standalone `\x1b`, bare 2-byte ambiguous Alt prefix (`\x1b]`, `\x1bP`, `\x1b_`,
   * `\x1b^`, `\x1bX`, `\x1b[`, `\x1bO`), stale unterminated control string (preserving any trailing
   * standalone `\x1b`), or stale incomplete CSI sequence after disambiguation delay.
   */
  flushEscape(): TerminalEvent[] {
    if (this.inPaste || this.pending.length === 0) return [];
    if (this.pending === '\x1b') {
      this.pending = '';
      return [{ kind: 'key', name: 'escape' }];
    }
    if (this.pending.startsWith('\x1b') && this.pending.length === 2 && AMBIGUOUS_ESC_PREFIXES.has(this.pending[1]!)) {
      const ch = this.pending[1]!;
      this.pending = '';
      return [decodeAltPrefixKey(ch)];
    }
    if (this.pending.startsWith('\x1b') && this.pending.length > 2 && CONTROL_STRING_INTRODUCERS.has(this.pending[1]!)) {
      const ch = this.pending[1]!;
      const buffered = this.pending;
      this.pending = '';
      if (buffered.length === 3 && buffered[2] === '\x1b') {
        return [decodeAltPrefixKey(ch), { kind: 'key', name: 'escape' }];
      }
      if (buffered.length > 3 && buffered.endsWith('\x1b')) {
        return [{ kind: 'key', name: 'escape' }];
      }
      const rest = buffered.slice(2);
      if (ch !== ']' && rest.length <= 16 && /^[\x20-\x7e]+$/.test(rest) && !looksLikeControlStringPayload(ch, rest)) {
        return [decodeAltPrefixKey(ch), ...this.feed(rest)];
      }
      return [];
    }
    if (this.pending.startsWith('\x1b[') && this.pending.length > 2) {
      this.pending = '';
      return [];
    }
    return [];
  }

  feed(chunk: string): TerminalEvent[] {
    const events: TerminalEvent[] = [];
    let data = this.pending + chunk;
    this.pending = '';

    while (data.length > 0) {
      if (this.inPaste) {
        const endIdx = data.indexOf('\x1b[201~');
        if (endIdx === -1) {
          // Keep last 5 chars in case end marker spans chunks
          const keep = Math.min(5, data.length);
          this.pasteBuf += data.slice(0, data.length - keep);
          this.pending = data.slice(data.length - keep);
          break;
        }
        this.pasteBuf += data.slice(0, endIdx);
        events.push({ kind: 'paste', text: this.pasteBuf });
        this.pasteBuf = '';
        this.inPaste = false;
        data = data.slice(endIdx + 6);
        continue;
      }

      if (data.startsWith('\x1b[200~')) {
        this.inPaste = true;
        this.pasteBuf = '';
        data = data.slice(6);
        continue;
      }

      if (data[0] === '\x1b') {
        // Consume/buffer OSC (`\x1b]...(\x07|\x1b\\)`), DCS (`\x1bP...\x1b\\`), APC (`\x1b_...\x1b\\`),
        // PM (`\x1b^...\x1b\\`), and SOS (`\x1bX...\x1b\\`) terminal response sequences across chunks
        // so late replies never leak into the composer as `Alt+]` + raw text.
        if (
          data.length >= 2
          && (data[1] === ']' || data[1] === 'P' || data[1] === '_' || data[1] === '^' || data[1] === 'X')
        ) {
          const isOsc = data[1] === ']';
          const bellIdx = isOsc ? data.indexOf('\x07', 2) : -1;
          const stIdx = data.indexOf('\x1b\\', 2);
          let endIdx = -1;
          let termLen = 0;
          if (bellIdx !== -1 && (stIdx === -1 || bellIdx < stIdx)) {
            endIdx = bellIdx;
            termLen = 1;
          } else if (stIdx !== -1) {
            endIdx = stIdx;
            termLen = 2;
          }
          const scanLimit = endIdx === -1 ? data.length : endIdx;
          let abortIdx = -1;
          for (let i = 2; i < scanLimit; i += 1) {
            const ch = data[i]!;
            if (ch === '\x03' || ch === '\x04' || ch === '\x18' || ch === '\x1a') {
              abortIdx = i;
              break;
            }
            if (ch === '\x1b' && i + 1 < data.length && data[i + 1] !== '\\') {
              abortIdx = i;
              break;
            }
          }
          if (abortIdx !== -1) {
            if (abortIdx === 2) {
              events.push(decodeAltPrefixKey(data[1]!));
            }
            data = data.slice(abortIdx);
            continue;
          }
          if (endIdx !== -1) {
            data = data.slice(endIdx + termLen);
            continue;
          }
          // Valid OSC sequences always have optional numeric parameter digits followed by `;`.
          // If a non-digit (other than `;` or a trailing `\x1b` awaiting ST) appears before `;`,
          // this is user `Alt+]` + typing (e.g. `Alt+]` + `1` + `a`), not a control string.
          if (isOsc && data.length > 2) {
            let nonOsc = false;
            for (let i = 2; i < data.length; i += 1) {
              const c = data[i]!;
              if (c === ';') break;
              if (c >= '0' && c <= '9') continue;
              if (c === '\x1b' && i === data.length - 1) break;
              nonOsc = true;
              break;
            }
            if (nonOsc) {
              events.push(decodeAltPrefixKey(']'));
              data = data.slice(2);
              continue;
            }
          }
          // Incomplete control string at chunk boundary: buffer up to 4 KiB, discard runaway payloads
          if (data.length <= 4096) {
            this.pending = data;
          }
          break;
        }
        // SGR mouse event: \x1b[<btn;col;row[Mm]
        const mouseMatch = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(data);
        if (mouseMatch) {
          const rawBtn = Number.parseInt(mouseMatch[1]!, 10);
          const col = Math.max(0, Number.parseInt(mouseMatch[2]!, 10) - 1);
          const row = Math.max(0, Number.parseInt(mouseMatch[3]!, 10) - 1);
          const suffix = mouseMatch[4]!;
          const baseBtn = rawBtn & 0b11;
          const isWheel = (rawBtn & 64) !== 0;
          const isMotion = (rawBtn & 32) !== 0;
          if (isWheel) {
            if ((rawBtn & 1) === 0) events.push({ kind: 'mouse_wheel', direction: 'up' });
            else events.push({ kind: 'mouse_wheel', direction: 'down' });
          } else {
            const kind = suffix === 'm' ? 'mouse_up' : isMotion ? 'mouse_drag' : 'mouse_down';
            events.push({
              kind,
              col,
              row,
              button: baseBtn,
              shift: (rawBtn & 4) !== 0,
              alt: (rawBtn & 8) !== 0,
              ctrl: (rawBtn & 16) !== 0,
            });
          }
          data = data.slice(mouseMatch[0].length);
          continue;
        }
        // Standard, Kitty CSI-u, modifyOtherKeys, or private CSI sequence (allows `:` subparams and ?, >, =, < prefixes)
        const csiMatch = /^\x1b\[([0-9:;<=>?]*)([A-Za-z~])/.exec(data);
        if (csiMatch) {
          const params = csiMatch[1] ?? '';
          const final = csiMatch[2]!;
          data = data.slice(csiMatch[0].length);

          // Ignore private terminal responses / focus events (\x1b[I, \x1b[O, \x1b[?1;2c, etc.)
          if (params.startsWith('?') || params.startsWith('>') || params.startsWith('=') || params.startsWith('<')) {
            continue;
          }
          if (final === 'I' || final === 'O') {
            continue;
          }

          if (final === 'Z') {
            events.push(makeKeyEvent('tab', { shift: true }));
            continue;
          }

          const parts = params.length > 0 ? params.split(';') : [];
          const modifyOtherKeys = final === '~' && params.startsWith('27;') && parts.length >= 3;

          if (final === 'u' || modifyOtherKeys) {
            const keyCodes = (parts[0] ?? '0').split(':');
            const mod = parseCsiModifierFlags(parts[1]);
            // Ignore Kitty key-release events (eventType === '3')
            if (!modifyOtherKeys && mod.eventType === '3') {
              continue;
            }
            const charCode = modifyOtherKeys
              ? Number.parseInt(parts[2] ?? '0', 10)
              : Number.parseInt(keyCodes[0] ?? '0', 10);

            // Normalize printable CSI-u / modifyOtherKeys text when only Shift / Lock modifiers are set
            if (((mod.modValue - 1) & 0b111110) === 0) {
              let text: string | undefined;
              const associatedText = final === 'u' ? parts[2] : undefined;
              if (associatedText) {
                const cps = associatedText.split(':').map((s) => Number.parseInt(s, 10));
                if (cps.length > 0 && cps.every(isPrintableCodePoint)) {
                  text = String.fromCodePoint(...cps);
                }
              } else if (isPrintableCodePoint(charCode)) {
                text = String.fromCodePoint(charCode);
                if (final === 'u') {
                  const shiftedCode = keyCodes[1] ? Number.parseInt(keyCodes[1], 10) : NaN;
                  if (mod.shift && isPrintableCodePoint(shiftedCode)) {
                    text = String.fromCodePoint(shiftedCode);
                  } else if (mod.shift !== mod.capsLock && charCode >= 97 && charCode <= 122) {
                    text = text.toUpperCase();
                  }
                }
              }
              if (text !== undefined) {
                for (const ch of text) {
                  events.push(makeKeyEvent(ch, { char: ch }));
                }
                continue;
              }
            }

            let logicalName: string | undefined;
            if (charCode === 13 || charCode === 10) logicalName = 'return';
            else if (charCode === 9) logicalName = 'tab';
            else if (charCode === 27) logicalName = 'escape';
            else if (charCode === 127 || charCode === 8) logicalName = 'backspace';
            else if (charCode === 32) logicalName = 'space';
            else if (final === 'u' && KITTY_PUA_KEY_MAP[charCode]) logicalName = KITTY_PUA_KEY_MAP[charCode];
            else if (charCode >= 32 && charCode <= 126) {
              const rawCh = String.fromCharCode(charCode);
              logicalName = charCode >= 65 && charCode <= 90 ? rawCh.toLowerCase() : rawCh;
            }
            if (logicalName) {
              events.push(makeKeyEvent(logicalName, { ctrl: mod.ctrl, alt: mod.alt, shift: mod.shift }));
            }
            continue;
          }

          const navMod = parseCsiModifierFlags(parts[1]);
          if (navMod.eventType === '3') continue;
          const modOpts = { ctrl: navMod.ctrl, alt: navMod.alt, shift: navMod.shift };

          if (final === 'A') events.push(makeKeyEvent('up', modOpts));
          else if (final === 'B') events.push(makeKeyEvent('down', modOpts));
          else if (final === 'C') events.push(makeKeyEvent('right', modOpts));
          else if (final === 'D') events.push(makeKeyEvent('left', modOpts));
          else if (final === 'H') events.push(makeKeyEvent('home', modOpts));
          else if (final === 'F') events.push(makeKeyEvent('end', modOpts));
          else if (final === 'P') events.push(makeKeyEvent('f1', modOpts));
          else if (final === 'Q') events.push(makeKeyEvent('f2', modOpts));
          else if (final === 'R') events.push(makeKeyEvent('f3', modOpts));
          else if (final === 'S') events.push(makeKeyEvent('f4', modOpts));
          else if (final === '~') {
            const code = Number.parseInt(parts[0] ?? '0', 10);
            const mapped = TILDE_KEY_MAP[code];
            if (mapped) events.push(makeKeyEvent(mapped, modOpts));
          }
          continue;
        }
        // Incomplete CSI sequence at end of chunk — buffer for next chunk
        if (data.startsWith('\x1b[') && data.length < 32 && /^\x1b\[[0-9:;<=>?]*$/.test(data)) {
          this.pending = data;
          break;
        }
        // SS3 sequences (\x1bO<ch>: application-mode arrows, F1-F4, Home, End, Keypad Enter, or split \x1bO)
        if (data.startsWith('\x1bO')) {
          if (data.length < 3) {
            this.pending = data;
            break;
          }
          const ch = data[2]!;
          const code = ch.charCodeAt(0);
          if (code < 0x40 || code > 0x7e) {
            events.push(decodeAltPrefixKey('O'));
            data = data.slice(2);
            continue;
          }
          if (ch === 'A') events.push({ kind: 'key', name: 'up' });
          else if (ch === 'B') events.push({ kind: 'key', name: 'down' });
          else if (ch === 'C') events.push({ kind: 'key', name: 'right' });
          else if (ch === 'D') events.push({ kind: 'key', name: 'left' });
          else if (ch === 'P') events.push({ kind: 'key', name: 'f1' });
          else if (ch === 'Q') events.push({ kind: 'key', name: 'f2' });
          else if (ch === 'R') events.push({ kind: 'key', name: 'f3' });
          else if (ch === 'S') events.push({ kind: 'key', name: 'f4' });
          else if (ch === 'H') events.push({ kind: 'key', name: 'home' });
          else if (ch === 'F') events.push({ kind: 'key', name: 'end' });
          else if (ch === 'M') events.push({ kind: 'key', name: 'return' });
          data = data.slice(3);
          continue;
        }
        // Standalone trailing ESC at chunk boundary — buffer so split CSI/SS3 sequences (`\x1b` + `[A`) stay intact.
        // Call `flushEscape()` after a short disambiguation timeout to emit a real Escape press.
        if (data.length === 1) {
          this.pending = data;
          break;
        }
        // Alt+Enter (\x1b\r or \x1b\n)
        if (data[1] === '\r' || data[1] === '\n') {
          events.push(makeKeyEvent('return', { alt: true }));
          data = data.slice(2);
          continue;
        }
        // Alt+Backspace (\x1b\x7f or \x1b\x08)
        if (data[1] === '\x7f' || data[1] === '\x08') {
          events.push(makeKeyEvent('backspace', { alt: true }));
          data = data.slice(2);
          continue;
        }
        // Alt+<letter> (preserve shift for uppercase letters)
        if (/^[a-zA-Z]$/.test(data[1]!)) {
          const ch = data[1]!;
          const isUpper = ch >= 'A' && ch <= 'Z';
          events.push(makeKeyEvent(ch.toLowerCase(), { alt: true, shift: isUpper }));
          data = data.slice(2);
          continue;
        }
        // Alt+<digit or printable punctuation> (excluding `[` and `O` handled above)
        const nextCode = data.charCodeAt(1);
        if (nextCode >= 0x20 && nextCode <= 0x7e && data[1] !== '[' && data[1] !== 'O') {
          events.push(makeKeyEvent(data[1]!, { alt: true }));
          data = data.slice(2);
          continue;
        }
        events.push({ kind: 'key', name: 'escape' });
        data = data.slice(1);
        continue;
      }

      const code = data.charCodeAt(0);
      if (code === 0) {
        events.push(makeKeyEvent('space', { ctrl: true }));
        data = data.slice(1);
      } else if (code === 13) {
        events.push({ kind: 'key', name: 'return' });
        data = data.slice(1);
      } else if (code === 10) {
        // Ctrl+J / LF newline
        events.push({ kind: 'key', name: 'j', ctrl: true });
        data = data.slice(1);
      } else if (code === 9) {
        events.push({ kind: 'key', name: 'tab' });
        data = data.slice(1);
      } else if (code === 127 || code === 8) {
        events.push({ kind: 'key', name: 'backspace' });
        data = data.slice(1);
      } else if (code >= 1 && code <= 26) {
        const letter = String.fromCharCode(code + 96);
        events.push({ kind: 'key', name: letter, ctrl: true });
        data = data.slice(1);
      } else {
        const cp = data.codePointAt(0)!;
        const ch = String.fromCodePoint(cp);
        if (isPrintableCodePoint(cp)) {
          events.push({ kind: 'key', name: ch, char: ch });
        }
        data = data.slice(ch.length);
      }
    }

    return events;
  }
}

export interface CompositorHeaderState {
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly gitBranch?: string | undefined;
  readonly activeFleetCount: number;
  readonly pendingApprovals: number;
  readonly queuedCount: number;
  readonly turnRunning: boolean;
  readonly statusMessage?: string | undefined;
}

export interface CompositorModalState {
  readonly kind: 'picker' | 'shortcuts' | 'surface';
  readonly title: string;
  readonly placeholder?: string | undefined;
  readonly query: string;
  readonly items: readonly PickerItem[];
  readonly selectedIndex: number;
  readonly bodyLines?: readonly string[] | undefined;
  readonly surfaceLayer?: SurfaceLayer | undefined;
}

export interface CompositorSearchState {
  readonly active: boolean;
  readonly query: string;
  readonly matchIndex: number;
}

export interface CompositorRenderState {
  readonly header: CompositorHeaderState;
  readonly splash: SplashOptions;
  readonly transcriptLines: readonly string[];
  /** Optional pre-painted typed Work Tree `Line[]` rows appended to the transcript viewport. */
  readonly workTreeLines?: readonly Line[] | undefined;
  readonly composer: ComposerBuffer;
  readonly pendingApproval?: ApprovalRecord | undefined;
  readonly queued: readonly QueuedMessageRecord[];
  readonly fleetPaneOpen: boolean;
  readonly fleetNodes: readonly FleetNodeRecord[];
  readonly modal?: CompositorModalState | null | undefined;
  readonly search?: CompositorSearchState | undefined;
  readonly theme: TuiThemePalette;
  readonly noColor?: boolean | undefined;
  readonly isLightTheme?: boolean | undefined;
  readonly terminalBg?: string | undefined;
  readonly terminalFg?: string | undefined;
  readonly extraLayers?: readonly SurfaceLayer[] | undefined;
  /** Runs BEFORE modal `composeLayers` so selection highlights never bleed over modals. */
  readonly preModalTransformGrid?: ((
    grid: TerminalBuffer,
    meta: { readonly transcriptStartRow: number; readonly transcriptHeight: number; readonly scrollTop: number; readonly historyLength: number },
  ) => void) | undefined;
  readonly transformGrid?: ((grid: TerminalBuffer) => void) | undefined;
}

export interface CursorPosition {
  readonly row: number; // 1-based terminal row
  readonly col: number; // 1-based terminal col
  readonly visible: boolean;
}

export interface ScreenFrame {
  readonly rows: string[];
  readonly grid: TerminalBuffer;
  readonly historyLines: readonly Line[];
  readonly transcriptStartRow: number;
  readonly transcriptHeight: number;
  readonly scrollTop: number;
  readonly cols: number;
  readonly height: number;
  readonly cursor: CursorPosition;
  readonly scrollOffset: number;
  readonly maxScrollOffset: number;
  readonly searchMatchCount: number;
}

/** Highlight case-insensitive search hits on a plain or ANSI-stripped transcript row. */
function highlightSearchRow(line: string, query: string, isCurrentMatch: boolean, noColor: boolean): string {
  if (!query) return line;
  const plain = stripAnsi(line);
  const lower = plain.toLowerCase();
  const qLower = query.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx === -1) return line;
  if (noColor) {
    return `${plain.slice(0, idx)}[${plain.slice(idx, idx + query.length)}]${plain.slice(idx + query.length)}`;
  }
  const open = isCurrentMatch ? '\x1b[1;30;43m' : '\x1b[7m';
  let out = '';
  let pos = 0;
  while (pos < plain.length) {
    const hit = lower.indexOf(qLower, pos);
    if (hit === -1) {
      out += plain.slice(pos);
      break;
    }
    out += plain.slice(pos, hit);
    out += `${open}${plain.slice(hit, hit + query.length)}\x1b[0m`;
    pos = hit + query.length;
  }
  return out;
}

function singleLine(text: string): string {
  return sanitizeDisplayText(text);
}

function sanitizeInputPreview(text: string): string {
  return stripAllAnsi(text).replace(/[\r\n\t]+/g, ' ');
}

/**
 * Pure frame builder: computes the exact full-screen row array, viewport scroll clamping,
 * search highlights, centered vaporwave splash, pinned header/footer, and modal overlay.
 */
export function buildScreenFrame(
  colsRaw: number,
  heightRaw: number,
  state: CompositorRenderState,
  scrollOffsetRaw: number,
  spinnerTick = 0,
): ScreenFrame {
  const cols = Math.max(40, colsRaw);
  const height = Math.max(12, heightRaw);
  const theme = state.theme;
  const noColor = Boolean(state.noColor || !theme.accent);
  const colorOn = !noColor;

  const AUTONOMY_ORDER: readonly AutonomyLevel[] = ['off', 'low', 'medium', 'high', 'max', 'yolo'];
  const renderAutonomyDial = (lvl: AutonomyLevel | undefined): string => {
    if (!lvl) return `mode:${ansiWrap(theme.warning, state.header.permissionMode)}`;
    const idx = AUTONOMY_ORDER.indexOf(lvl);
    const bar = AUTONOMY_ORDER.map((_, i) => (i <= idx ? '━' : '┄')).join('');
    const label = lvl === 'yolo' ? 'YOLO!' : lvl === 'off' ? 'off(plan)' : lvl;
    const styledLabel = lvl === 'yolo'
      ? ansiWrap(theme.danger, ansiBold(label, colorOn))
      : ansiWrap(theme.warning, label);
    return `autonomy:[${ansiWrap(lvl === 'yolo' ? theme.danger : theme.accent, bar)}] ${styledLabel}`;
  };

  // 1. Build Pinned Header (2 rows)
  const spinGlyph = state.header.turnRunning
    ? ansiWrap(theme.accent, `${SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length]} `)
    : ansiWrap(theme.accent, '◆ ');
  const safeDriver = sanitizeDisplayText(state.header.driverId);
  const safeModel = state.header.model ? sanitizeDisplayText(state.header.model) : '';
  const safeBranch = state.header.gitBranch ? sanitizeDisplayText(state.header.gitBranch) : '';
  const headerParts = [
    `${spinGlyph}${ansiBold('GoodVibes v4', colorOn)}`,
    ansiBold(`${safeDriver}${safeModel ? `:${safeModel}` : ''}`, colorOn),
    renderAutonomyDial(state.header.autonomyLevel),
    ...(safeBranch ? [`git:${ansiWrap(theme.success, safeBranch)}`] : []),
    ...(state.header.activeFleetCount > 0 ? [`fleet:${ansiWrap(theme.accent, String(state.header.activeFleetCount))}`] : []),
    ...(state.header.pendingApprovals > 0 ? [`approvals:${ansiWrap(theme.danger, String(state.header.pendingApprovals))}`] : []),
    ...(state.header.queuedCount > 0 ? [`queued:${ansiWrap(theme.accent, String(state.header.queuedCount))}`] : []),
  ];
  const headerRow1 = fitDisplayWidth(` ${headerParts.join(ansiWrap(theme.border, ' │ '))}`, cols);
  const headerRule = ansiWrap(theme.border, '─'.repeat(cols));
  const headerRows = [headerRow1, headerRule];

  // 2. Build Pinned Footer (approval bar + queued tray + fleet drawer + search bar + composer box + hints)
  const searchBarHeight = state.search?.active ? 1 : 0;
  const reservedNonFleetFooterPre = (state.pendingApproval ? 2 : 0) + (state.queued.length > 0 ? 1 : 0);
  const footerPreRows: string[] = [];

  if (state.fleetPaneOpen) {
    // Guarantee room for header (2) + min viewport (1) + non-fleet footerPre + search + min composer (3) + hint (1)
    const fleetBudget = height - headerRows.length - 1 - reservedNonFleetFooterPre - searchBarHeight - 3 - 1;
    if (fleetBudget >= 3) {
      const title = '─ Agent / Autonomy & Fleet Cockpit ';
      footerPreRows.push(ansiWrap(theme.accent, `┌${title}${'─'.repeat(Math.max(2, cols - title.length - 2))}┐`));
      if (state.fleetNodes.length === 0) {
        footerPreRows.push(fitDisplayWidth(`${ansiWrap(theme.accent, '│')} ${ansiWrap(theme.muted, 'No active subagents or external harnesses running.')}`, cols));
      } else {
        const maxFleetRows = Math.min(4, fleetBudget - 2);
        for (const n of state.fleetNodes.slice(0, maxFleetRows)) {
          const dot = n.status === 'running' ? ansiWrap(theme.success, '●') : ansiWrap(theme.muted, '○');
          const line = `${ansiWrap(theme.accent, '│')} ${dot} ${singleLine(n.label)} [${singleLine(n.status)}] (${singleLine(n.driverId ?? n.kind)})`;
          footerPreRows.push(fitDisplayWidth(line, cols));
        }
      }
      footerPreRows.push(ansiWrap(theme.accent, `└${'─'.repeat(Math.max(2, cols - 2))}┘`));
    } else if (fleetBudget >= 1) {
      footerPreRows.push(
        fitDisplayWidth(
          ` ${ansiWrap(theme.accent, `▸ Fleet (${state.fleetNodes.length}):`)} ${ansiWrap(theme.muted, 'expand terminal height to view details')}`,
          cols,
        ),
      );
    }
  }

  if (state.pendingApproval) {
    const a = state.pendingApproval;
    const summary = truncateDisplay(singleLine(redactLocalText(a.summary)), Math.max(16, cols - 32));
    footerPreRows.push(
      fitDisplayWidth(
        ` ${ansiWrap(theme.warning, '▲ Approval:')} ${ansiBold(singleLine(a.toolName), colorOn)} (${singleLine(a.riskClass)}) — ${summary}`,
        cols,
      ),
    );
    footerPreRows.push(
      fitDisplayWidth(
        `   [${ansiWrap(theme.success, 'y')}] once  [${ansiWrap(theme.accent, 'a')}] session  [${ansiWrap(theme.accent, 'w')}] workspace  [${ansiWrap(theme.danger, 'n')}] deny`,
        cols,
      ),
    );
  }

  if (state.queued.length > 0) {
    const preview = state.queued
      .slice(0, 2)
      .map((q, i) => `#${i + 1} ${truncateDisplay(singleLine(q.content), 36)}`)
      .join(' · ');
    footerPreRows.push(
      fitDisplayWidth(` ${ansiWrap(theme.accent, `▸ Queued (${state.queued.length}):`)} ${preview}`, cols),
    );
  }

  // Composer box (up to 4 visible lines inside border)
  const composerInnerWidth = Math.max(12, cols - 6);
  const wrappedComposer = state.composer.renderWrappedLines(composerInnerWidth);
  const maxComposerLines = Math.min(4, Math.max(1, height - headerRows.length - footerPreRows.length - searchBarHeight - 4));
  let visibleStart = 0;
  if (wrappedComposer.cursorRow >= maxComposerLines) {
    visibleStart = wrappedComposer.cursorRow - maxComposerLines + 1;
  }
  const visibleComposerLines = wrappedComposer.lines.slice(visibleStart, visibleStart + maxComposerLines);
  const composerBoxRows: string[] = [];
  const topLabel = state.header.turnRunning ? '─ Type follow-up (queued) or Esc to cancel ' : '─ Prompt (Enter send · Shift+Enter newline · Alt+E $EDITOR) ';
  composerBoxRows.push(
    ansiWrap(theme.border, `╭${truncateDisplay(topLabel, Math.max(4, cols - 2))}${'─'.repeat(Math.max(0, cols - 2 - getDisplayWidth(truncateDisplay(topLabel, Math.max(4, cols - 2)))))}╮`),
  );
  visibleComposerLines.forEach((line, idx) => {
    const prefix = idx === 0 && visibleStart === 0 ? ansiWrap(theme.accent, '❯') : ansiWrap(theme.muted, '·');
    const content = line.length === 0 && idx === 0 && state.composer.isEmpty()
      ? ansiWrap(theme.muted, 'Ask GoodVibes anything, @file to attach, or Ctrl+K for commands...')
      : stripAllAnsi(line);
    const inner = fitDisplayWidth(content, composerInnerWidth);
    composerBoxRows.push(`${ansiWrap(theme.border, '│')} ${prefix} ${inner} ${ansiWrap(theme.border, '│')}`);
  });
  composerBoxRows.push(ansiWrap(theme.border, `╰${'─'.repeat(Math.max(2, cols - 2))}╯`));

  // Search bar or hint line
  const statusNotice = state.header.statusMessage ? ` ${ansiWrap(theme.warning, truncateDisplay(singleLine(state.header.statusMessage), Math.floor(cols / 2)))} │ ` : ' ';
  const defaultHint = state.pendingApproval
    ? ansiWrap(theme.warning, 'Keys: y once · a session · w workspace · n deny · Ctrl+K palette')
    : ansiWrap(theme.muted, 'Ctrl+K Palette · Ctrl+R History · Ctrl+F Search · Shift+Tab Mode · F2 Fleet · ? Help');
  const hintRow = fitDisplayWidth(`${statusNotice}${defaultHint}`, cols);

  const footerTotalHeight = footerPreRows.length + searchBarHeight + composerBoxRows.length + 1;

  // 3. Build Scrollable Viewport (either centered vaporwave splash OR transcript + search + scrollback)
  const viewportHeight = Math.max(1, height - headerRows.length - footerTotalHeight);
  const viewportRows: string[] = [];
  const viewportCellLines: Line[] = [];
  const historyLines: Line[] = [];
  let clampedScroll = 0;
  let maxScroll = 0;
  let scrollTop = 0;
  let searchMatchCount = 0;
  let searchStatusRow = '';
  const hasTranscript = state.transcriptLines.length > 0 || (state.workTreeLines?.length ?? 0) > 0;

  if (!hasTranscript) {
    const splashRows = renderSplashAnsi(cols, { ...state.splash, noColor, isLightTheme: state.isLightTheme });
    const topPad = Math.max(0, Math.floor((viewportHeight - splashRows.length) / 2));
    for (let i = 0; i < topPad && viewportRows.length < viewportHeight; i += 1) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }
    for (const row of splashRows) {
      if (viewportRows.length >= viewportHeight) break;
      const fitted = fitDisplayWidth(row, cols);
      viewportRows.push(fitted);
      viewportCellLines.push(stringToLine(fitted, { width: cols, chrome: true }));
    }
    while (viewportRows.length < viewportHeight) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }
  } else {
    interface WrappedTranscriptRow {
      readonly text: string;
      readonly line: Line;
    }
    const wrappedTranscript: WrappedTranscriptRow[] = [];
    const innerCols = Math.max(20, cols - 2);
    for (const rawLine of state.transcriptLines) {
      const plainRaw = stripAnsi(rawLine);
      const isCodeBorder = /^[┌└]─/.test(plainRaw);
      const isCodeBody = plainRaw.startsWith('│ ');
      const segs = wrapAnsiLineDetailed(rawLine, innerCols);
      segs.forEach((seg, segIdx) => {
        const text = ` ${seg.text}`;
        const joinMeta = segIdx > 0 && !isCodeBorder
          ? { wrapJoin: seg.wrapJoin ?? ('' as const) }
          : {};
        const cellLine = stringToLine(text, {
          width: cols,
          chrome: isCodeBorder,
          padChrome: true,
          verbatim: isCodeBody,
          ...joinMeta,
        });
        if (cellLine[0]) cellLine[0].chrome = true;
        // Only the first segment of a code-block line carries the leading `│ ` gutter;
        // wrapped continuation segments have code content starting at column 1.
        if (isCodeBody && segIdx === 0) {
          if (cellLine[1]) cellLine[1].chrome = true;
          if (cellLine[2]) cellLine[2].chrome = true;
        }
        wrappedTranscript.push({ text, line: cellLine });
      });
    }

    if (state.workTreeLines && state.workTreeLines.length > 0) {
      for (const wtLine of state.workTreeLines) {
        const plain = wtLine.map((c) => c.char).join('').trimEnd();
        wrappedTranscript.push({ text: fitDisplayWidth(plain, cols), line: wtLine });
      }
    }

    for (const entry of wrappedTranscript) {
      historyLines.push(entry.line);
    }

    const searchQuery = state.search?.active ? state.search.query.trim() : '';
    const matchLineIndices: number[] = [];
    if (searchQuery) {
      const qLower = searchQuery.toLowerCase();
      wrappedTranscript.forEach((entry, idx) => {
        if (stripAnsi(entry.text).toLowerCase().includes(qLower)) {
          matchLineIndices.push(idx);
        }
      });
      searchMatchCount = matchLineIndices.length;
    }

    const scrolledSliceHeight = viewportHeight > 1 ? viewportHeight - 1 : viewportHeight;
    maxScroll = wrappedTranscript.length > viewportHeight
      ? wrappedTranscript.length - scrolledSliceHeight
      : 0;
    clampedScroll = Math.max(0, Math.min(maxScroll, scrollOffsetRaw));

    const activeMatchLine = searchMatchCount > 0 && state.search
      ? matchLineIndices[((state.search.matchIndex % searchMatchCount) + searchMatchCount) % searchMatchCount]
      : undefined;

    if (activeMatchLine !== undefined) {
      const targetOffsetFromBottom = Math.max(
        0,
        Math.min(maxScroll, wrappedTranscript.length - 1 - activeMatchLine - Math.floor(scrolledSliceHeight / 2)),
      );
      clampedScroll = targetOffsetFromBottom;
    }

    const hasScrollPill = clampedScroll > 0 && viewportHeight > 1;
    const transcriptSliceHeight = hasScrollPill ? viewportHeight - 1 : viewportHeight;
    const endIndex = wrappedTranscript.length - clampedScroll;
    const startIndex = Math.max(0, endIndex - transcriptSliceHeight);
    scrollTop = startIndex;
    const slice = wrappedTranscript.slice(startIndex, endIndex);

    for (let i = 0; i < slice.length; i += 1) {
      const absIdx = startIndex + i;
      const item = slice[i]!;
      if (searchQuery) {
        const rendered = fitDisplayWidth(highlightSearchRow(item.text, searchQuery, absIdx === activeMatchLine, noColor), cols);
        viewportRows.push(rendered);
        viewportCellLines.push(stringToLine(rendered, { width: cols }));
      } else {
        viewportRows.push(fitDisplayWidth(item.text, cols));
        viewportCellLines.push(item.line);
      }
    }
    while (viewportRows.length < transcriptSliceHeight) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }

    if (hasScrollPill) {
      const pillPlain = ` ↓ Back to bottom (${clampedScroll} line${clampedScroll === 1 ? '' : 's'} below · End) `;
      const pill = noColor ? pillPlain : `\x1b[1;30;46m${pillPlain}\x1b[0m`;
      const padLeft = Math.max(0, cols - getDisplayWidth(pillPlain) - 1);
      const pillRow = fitDisplayWidth(`${' '.repeat(padLeft)}${pill}`, cols);
      viewportRows.push(pillRow);
      viewportCellLines.push(stringToLine(pillRow, { width: cols, chrome: true }));
    }
  }

  if (state.search?.active) {
    const matchInfo = state.search.query.trim()
      ? searchMatchCount > 0
        ? `${((state.search.matchIndex % searchMatchCount) + searchMatchCount) % searchMatchCount + 1}/${searchMatchCount}`
        : '0/0'
      : 'type to search';
    searchStatusRow = fitDisplayWidth(
      ` ${ansiWrap(theme.accent, 'Search (Ctrl+F):')} ${sanitizeInputPreview(state.search.query)}  ${ansiWrap(theme.muted, `[${matchInfo} · Enter next · Esc close]`)}`,
      cols,
    );
  }

  // Assemble full screen rows
  const rows: string[] = [
    ...headerRows,
    ...viewportRows,
    ...footerPreRows,
    ...(state.search?.active ? [searchStatusRow] : []),
    ...composerBoxRows,
    hintRow,
  ];
  while (rows.length < height) rows.push(' '.repeat(cols));
  if (rows.length > height) rows.length = height;

  // Compute hardware cursor inside composer box (1-based)
  const composerFirstContentRow = headerRows.length + viewportRows.length + footerPreRows.length + searchBarHeight + 2; // +1 border, +1 1-based
  const cursorVisibleRow = Math.max(0, Math.min(visibleComposerLines.length - 1, wrappedComposer.cursorRow - visibleStart));
  let cursor: CursorPosition = {
    row: Math.min(height, composerFirstContentRow + cursorVisibleRow),
    col: Math.min(cols - 2, 5 + wrappedComposer.cursorCol), // "│ ❯ " = 4 cols, +1 1-based
    visible: !state.modal && !state.search?.active,
  };

  // Populate 2D typed Cell-grid from base screen rows (before modal overlay so dimming works cleanly!)
  const grid = new TerminalBuffer(cols, height);
  const transcriptStartRow = headerRows.length;
  // Exclude the non-transcript "Back to bottom" pill row from SelectionManager's selectable height
  const hasBottomPill = hasTranscript && clampedScroll > 0 && viewportHeight > 1;
  const transcriptHeight = hasBottomPill ? viewportRows.length - 1 : viewportRows.length;
  for (let y = 0; y < height; y += 1) {
    if (y >= transcriptStartRow && y < transcriptStartRow + viewportRows.length) {
      const vpLine = viewportCellLines[y - transcriptStartRow];
      grid.blitLine(y, vpLine ?? stringToLine(rows[y] ?? '', { width: cols }));
    } else {
      grid.blitLine(y, stringToLine(rows[y] ?? '', { width: cols, chrome: true }));
    }
  }

  // Apply pre-modal transforms (e.g. text selection highlight) BEFORE modals dim/cover the grid
  state.preModalTransformGrid?.(grid, {
    transcriptStartRow,
    transcriptHeight,
    scrollTop,
    historyLength: historyLines.length,
  });

  // 4. Overlay Centered Modal Layer if active (both on `rows` for string callers AND as dimmed `SurfaceLayer` on `grid`)
  const layersToCompose: SurfaceLayer[] = [...(state.extraLayers ?? [])];
  if (state.modal) {
    const modal = state.modal;
    if (modal.kind === 'surface' && modal.surfaceLayer) {
      layersToCompose.push(modal.surfaceLayer);
      cursor = { row: 1, col: 1, visible: false };
    } else {
      const modalWidth = Math.max(36, Math.min(cols - 4, 76));
      const innerWidth = modalWidth - 4;
      const modalRows: string[] = [];
      const titleStr = `─ ${truncateDisplay(singleLine(modal.title), innerWidth - 2)} `;
      modalRows.push(ansiWrap(theme.accent, `╭${titleStr}${'─'.repeat(Math.max(0, modalWidth - 2 - getDisplayWidth(titleStr)))}╮`));

      if (modal.kind === 'picker') {
        const safeQuery = sanitizeInputPreview(modal.query);
        const searchText = safeQuery
          ? `${ansiWrap(theme.accent, '>')} ${safeQuery}`
          : `${ansiWrap(theme.accent, '>')} ${ansiWrap(theme.muted, singleLine(modal.placeholder ?? 'Type to filter...'))}`;
        modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(searchText, innerWidth)} ${ansiWrap(theme.accent, '│')}`);
        modalRows.push(ansiWrap(theme.border, `├${'─'.repeat(modalWidth - 2)}┤`));
        const filtered = filterPickerItems(modal.items, modal.query);
        const maxRows = Math.max(3, Math.min(10, height - 10));
        const clampedSel = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex)) : 0;
        const winStart = clampedSel >= maxRows ? clampedSel - maxRows + 1 : 0;
        const windowItems = filtered.slice(winStart, winStart + maxRows);
        if (windowItems.length === 0) {
          modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(ansiWrap(theme.muted, 'No matching items.'), innerWidth)} ${ansiWrap(theme.accent, '│')}`);
        } else {
          windowItems.forEach((item, idx) => {
            const isSel = winStart + idx === clampedSel;
            const cat = item.category ? `[${singleLine(item.category)}] ` : '';
            const det = item.detail ? ` — ${singleLine(item.detail)}` : '';
            const plain = truncateDisplay(`${isSel ? '▸ ' : '  '}${cat}${singleLine(item.label)}${det}`, innerWidth);
            const styled = isSel
              ? (noColor ? fitDisplayWidth(`> ${plain.slice(2)}`, innerWidth) : `\x1b[1;30;46m${fitDisplayWidth(plain, innerWidth)}\x1b[0m`)
              : fitDisplayWidth(plain, innerWidth);
            modalRows.push(`${ansiWrap(theme.accent, '│')} ${styled} ${ansiWrap(theme.accent, '│')}`);
          });
        }
        modalRows.push(ansiWrap(theme.border, `├${'─'.repeat(modalWidth - 2)}┤`));
        modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(ansiWrap(theme.muted, '↑/↓ move · Enter select · Esc cancel'), innerWidth)} ${ansiWrap(theme.accent, '│')}`);
      } else {
        for (const line of (modal.bodyLines ?? []).slice(0, Math.max(4, height - 8))) {
          modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(line, innerWidth)} ${ansiWrap(theme.accent, '│')}`);
        }
        modalRows.push(ansiWrap(theme.border, `├${'─'.repeat(modalWidth - 2)}┤`));
        modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(ansiWrap(theme.muted, 'Press Esc or Enter to close'), innerWidth)} ${ansiWrap(theme.accent, '│')}`);
      }
      modalRows.push(ansiWrap(theme.accent, `╰${'─'.repeat(modalWidth - 2)}╯`));

      const startRow = Math.max(1, Math.floor((height - modalRows.length) / 2));
      const startCol = Math.max(0, Math.floor((cols - modalWidth) / 2));
      const leftPad = ' '.repeat(startCol);
      const rightPad = ' '.repeat(Math.max(0, cols - startCol - modalWidth));
      const layerLines: Line[] = [];
      modalRows.forEach((mRow, idx) => {
        const targetRow = startRow + idx;
        if (targetRow >= 0 && targetRow < rows.length) {
          rows[targetRow] = `${leftPad}${mRow}${rightPad}`;
        }
        const parsedRow = stringToLine(mRow, { width: modalWidth, chrome: true });
        for (const cell of parsedRow) {
          if (!cell.bg) cell.bg = state.isLightTheme ? '#f6f8fa' : '#161b22';
        }
        layerLines.push(parsedRow);
      });
      layersToCompose.push({ x: startCol, y: startRow, lines: layerLines, dim: true });
      cursor = { row: 1, col: 1, visible: false };
    }
  }

  if (layersToCompose.length > 0) {
    composeLayers(grid, layersToCompose, {
      isLight: state.isLightTheme,
      terminalBg: state.terminalBg,
      terminalFg: state.terminalFg,
    });
  }

  return {
    rows,
    grid,
    historyLines,
    transcriptStartRow,
    transcriptHeight,
    scrollTop,
    cols,
    height,
    cursor,
    scrollOffset: clampedScroll,
    maxScrollOffset: maxScroll,
    searchMatchCount,
  };
}

/**
 * Compute minimal ANSI diff string to transition from `prevRows` to `nextFrame`
 * wrapped in Synchronized Output markers (`\x1b[?2026h`...`\x1b[?2026l`).
 */
export function diffFramesToAnsi(nextFrame: ScreenFrame, prevRows: readonly string[] | null): string {
  const parts: string[] = [SYNC_OUTPUT_START, '\x1b[?25l'];
  const fullRedraw = !prevRows || prevRows.length !== nextFrame.rows.length;
  for (let r = 0; r < nextFrame.rows.length; r += 1) {
    const nextRow = nextFrame.rows[r]!;
    if (fullRedraw || prevRows[r] !== nextRow) {
      parts.push(`\x1b[${r + 1};1H\x1b[2K${nextRow}\x1b[0m`);
    }
  }
  if (nextFrame.cursor.visible) {
    parts.push(`\x1b[${nextFrame.cursor.row};${nextFrame.cursor.col}H\x1b[?25h`);
  }
  parts.push(SYNC_OUTPUT_END);
  return parts.join('');
}

/**
 * Double-buffered full-screen 2D Cell-grid TUI compositor managing alternate-screen lifecycle,
 * COW buffer diffing (`DiffEngine`), scrollback state, and safe restoration on exit.
 */
export class TuiCompositor {
  private frontBuffer: TerminalBuffer | null = null;
  private backBuffer: TerminalBuffer | null = null;
  private readonly diffEngine: DiffEngine;
  private readonly lifecycle: TerminalLifecycleController;
  private active = false;
  private scrollOffset = 0;
  private spinnerTick = 0;
  private lastFrame: ScreenFrame | null = null;

  constructor(
    private readonly write: (ansi: string) => void,
    private readonly getSize: () => { readonly cols: number; readonly rows: number } = () => ({
      cols: process.stdout.columns ?? 100,
      rows: process.stdout.rows ?? 30,
    }),
    caps: TerminalCapabilities = probeTermCaps(process.stdout.isTTY ? process.stdout : undefined, process.env),
  ) {
    this.diffEngine = new DiffEngine(caps);
    this.lifecycle = createTerminalLifecycle({
      write: this.write,
      inlineMode: false,
      mouseCapture: true,
    });
  }

  setCapabilities(caps: TerminalCapabilities): void {
    this.diffEngine.setCapabilities(caps);
    this.invalidate();
  }

  getLastFrame(): ScreenFrame | null {
    return this.lastFrame;
  }

  isActive(): boolean {
    return this.active;
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.frontBuffer = null;
    this.backBuffer = null;
    this.diffEngine.reset();
    this.lifecycle.enter();
  }

  leave(): void {
    if (!this.active) return;
    this.active = false;
    this.frontBuffer = null;
    this.backBuffer = null;
    this.diffEngine.reset();
    this.lifecycle.restore();
  }

  /** Scroll directly to an absolute transcript history row (used by Work Tree focus navigation). */
  scrollToHistoryRow(row: number): void {
    const frame = this.lastFrame;
    if (!frame) return;
    const total = frame.historyLines.length;
    // When currently at bottom (`scrollOffset === 0`), `frame.transcriptHeight` is the full viewport
    // height; scrolling up reserves 1 row for the "Back to bottom" pill when height > 1.
    const scrolledSliceHeight = frame.scrollOffset > 0
      ? frame.transcriptHeight
      : (frame.transcriptHeight > 1 ? frame.transcriptHeight - 1 : frame.transcriptHeight);
    const offset = Math.max(0, Math.min(frame.maxScrollOffset, total - 1 - row - Math.floor(scrolledSliceHeight / 2)));
    this.scrollOffset = offset;
  }

  invalidate(): void {
    this.frontBuffer = null;
    this.diffEngine.reset();
  }

  getScrollOffset(): number {
    return this.scrollOffset;
  }

  scrollBy(deltaLines: number): void {
    const max = this.lastFrame?.maxScrollOffset ?? 0;
    this.scrollOffset = Math.max(0, Math.min(max, this.scrollOffset + deltaLines));
  }

  scrollToBottom(): void {
    this.scrollOffset = 0;
  }

  scrollToTop(): void {
    this.scrollOffset = this.lastFrame?.maxScrollOffset ?? 0;
  }

  tickSpinner(): void {
    this.spinnerTick = (this.spinnerTick + 1) % SPINNER_FRAMES.length;
  }

  render(state: CompositorRenderState): ScreenFrame {
    const { cols, rows } = this.getSize();
    const frame = buildScreenFrame(cols, rows, state, this.scrollOffset, this.spinnerTick);
    state.transformGrid?.(frame.grid);
    this.scrollOffset = frame.scrollOffset;
    this.lastFrame = frame;
    if (this.active) {
      if (!this.backBuffer) {
        this.backBuffer = new TerminalBuffer(frame.cols, frame.height);
      }
      this.backBuffer.reset(frame.cols, frame.height, this.frontBuffer);
      for (let y = 0; y < frame.height; y += 1) {
        this.backBuffer.blitLine(y, frame.grid.cells[y]!);
      }
      const needClear =
        !this.frontBuffer
        || this.frontBuffer.width !== this.backBuffer.width
        || this.frontBuffer.height !== this.backBuffer.height;
      const out = this.diffEngine.diff(this.frontBuffer, this.backBuffer, frame.cursor, needClear);
      if (out) this.write(out);
      // Swap double buffers without cloning
      const prevFront = this.frontBuffer;
      this.frontBuffer = this.backBuffer;
      this.frontBuffer.clearDirty();
      this.backBuffer = prevFront;
    }
    return frame;
  }
}

export const TUI_SHORTCUTS_HELP_LINES: readonly string[] = [
  'Ctrl+K / Ctrl+P   Open Command Palette (modals, models, diff, bookmarks, MCP)',
  'Ctrl+R            Reverse history search (loads into composer)',
  'Ctrl+F            In-transcript search (Enter next · Esc close)',
  'Shift+Tab         Cycle autonomy / permission level (2-step confirm for YOLO!)',
  'Ctrl+O / F2       Toggle Agent / Autonomy & Fleet cockpit',
  'Alt+Up            Focus Work Tree beads (arrows/Enter/y copy/b bookmark/Esc)',
  'Mouse drag        Select transcript text (strips chrome & auto-copies)',
  'Ctrl+G <key>      Leader chords (e=$EDITOR · m=Models · d=Diff · c=Context · b=Bookmarks · s=Setup)',
  'Ctrl+U / Alt+K    Emacs kill to start/end of line (Ctrl+W/Alt+D word)',
  'Ctrl+Y / Alt+Y    Yank / Yank-pop from Kill Ring (or redo)',
  'Shift+Enter       Insert newline in multiline composer (or Alt+Enter / Ctrl+J)',
  'PageUp / PageDown Scroll transcript (or mouse wheel · End = bottom)',
  'y / a / w / n     Approve once / session / workspace or deny (when pending)',
  'Ctrl+Z            Undo in composer',
  'Esc / Ctrl+C      Close modal, cancel active turn, or exit',
];
