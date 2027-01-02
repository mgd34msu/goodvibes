import { shownMessage, type ApprovalRecord, type AutonomyLevel, type FleetNodeRecord, type PermissionMode, type PluginText, type QueuedMessageRecord } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  AGENT_WORDS, approvalChangeTitle, approvalChoices, approvalDetailLabel, approvalKind, approvalNetworkText, approvalReasonText, approvalSummary, askerElsewhere,
  changeRows, formatElapsed, nameOfProgram, stateWords, type ChangeRow,
} from '@goodvibes/client-runtime';
import { formatQuestionLines, inOneLine, QUESTION_HINT } from '../plugin-ui-events.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { widthBelowChat } from './status-notice.ts';
import {
  clampTerminalDimension,
  composeLayers,
  DiffEngine,
  probeTermCaps,
  stringToLine,
  TerminalBuffer,
  textColumns,
  type Line,
  type SurfaceLayer,
  type TerminalCapabilities,
} from './cell-grid.ts';
import { ComposerBuffer } from './composer.ts';
import { ALT_KEY, type KeybindingsManager } from './keybindings.ts';
import type { MainKeys } from './modal-key-contexts.ts';
import { buildCommandPaletteModal, buildShortcutsHelpModal, buildSurfaceModalLayer } from './modals.ts';
import type { PlaceOnScreen } from './keypress-guard.ts';
import { filterPickerItems, type PickerItem } from './palette.ts';
import {
  buildComposerPopupLayer,
  firstLines,
  readableOn,
  tailText,
  type KitRow,
  type SurfaceHitTarget,
} from './surface-kit.ts';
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
  type TerminalLifecycleController,
} from './selection-clipboard.ts';
import { renderSplashAnsi, type SplashOptions } from './splash.ts';
import {
  getThemeTokens,
  hexToBgSgr,
  hexToFgSgr,
  paintGradientText,
  type TuiThemePalette,
  type TuiThemeTokens,
} from './themes.ts';
import type { GroupLink } from './row-group.ts';
import { isLongText, textGroups } from './text-chunks.ts';
import { TranscriptRows, type BlockStart, type FoundRow, type Place } from './transcript-rows.ts';
import { TERM_PASTE_DISABLE, TERM_PASTE_ENABLE } from './key-input-buffer.ts';
import { linkedText } from './url-detection.ts';
import { fitDisplayWidth, getDisplayWidth, segmentGraphemes, stripAnsi, truncateDisplay, wrapAnsiLine, wrapAnsiLineDetailed } from './width.ts';
import { computeWrappedTranscriptRows, type DrawnRow, type TranscriptRow, type WrapCacheStats } from './wrap-cache.ts';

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
  readonly unsupportedMod: boolean;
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
    unsupportedMod: (bits & 0b111000) !== 0,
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
const ESCAPE_DISAMBIGUATION_MS = 25;
const ESCAPE_SEQUENCE_CONTINUATION_MS = 1_000;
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
  private discardingCtrlString: { readonly isOsc: boolean; sawEsc: boolean } | null = null;
  private discardingCsi = false;
  /** Whether the person is at this window, as the terminal said last. Undefined until it has said so: many never do. */
  hasFocus: boolean | undefined;

  isInPaste(): boolean {
    return this.inPaste;
  }

  /**
   * Flush a stuck bracketed paste if no terminator (`\x1b[201~`) arrives within the paste
   * inactivity timeout, preventing permanent TUI deadlock on dropped end markers.
   */
  flushStalePaste(): TerminalEvent[] {
    if (!this.inPaste) return [];
    const text = this.pasteBuf + this.pending;
    this.pasteBuf = '';
    this.pending = '';
    this.inPaste = false;
    return text.length > 0 ? [{ kind: 'paste', text }] : [];
  }

  hasPendingEscape(): boolean {
    if (this.inPaste) return false;
    if (this.discardingCtrlString !== null || this.discardingCsi) return true;
    if (this.pending.length === 0) return false;
    if (this.pending === '\x1b') return true;
    if (this.pending.startsWith('\x1b') && this.pending.length >= 2) {
      const ch = this.pending[1]!;
      if (CONTROL_STRING_INTRODUCERS.has(ch)) return true;
      if (ch === '[') return true;
      if (this.pending.length === 2 && ch === 'O') return true;
    }
    const leadCode = this.pending.charCodeAt(0);
    if (
      leadCode === 0x9d
      || leadCode === 0x90
      || leadCode === 0x9f
      || leadCode === 0x9e
      || leadCode === 0x98
      || leadCode === 0x9b
      || leadCode === 0x8f
    ) {
      return true;
    }
    return false;
  }

  /**
   * Choose the appropriate flush timeout for the buffered escape sequence:
   * - Standalone `\x1b`, bare 2-byte ambiguous Alt prefixes, and short printable Alt+letter typing
   *   use `shortMs` (e.g. 25ms) so interactive Escape/Alt presses remain snappy.
   * - In-progress multi-byte CSI sequences (e.g. split `\x1b[200` bracketed-paste introducers,
   *   SGR mouse, Kitty CSI-u) and multi-byte OSC/DCS/APC control strings use `longMs` (e.g. 1000ms)
   *   so SSH/WAN packet jitter does not split pastes or leak OSC replies into the composer.
   */
  getPendingFlushDelayMs(shortMs = ESCAPE_DISAMBIGUATION_MS, longMs = ESCAPE_SEQUENCE_CONTINUATION_MS): number | null {
    if (!this.hasPendingEscape()) return null;
    if (this.discardingCtrlString !== null || this.discardingCsi) return longMs;
    if (this.pending === '\x1b') return shortMs;
    const leadCode = this.pending.charCodeAt(0);
    if (
      leadCode === 0x9d
      || leadCode === 0x90
      || leadCode === 0x9f
      || leadCode === 0x9e
      || leadCode === 0x98
      || leadCode === 0x9b
      || leadCode === 0x8f
    ) {
      return this.pending.length === 1 ? shortMs : longMs;
    }
    if (this.pending.length === 2 && AMBIGUOUS_ESC_PREFIXES.has(this.pending[1]!)) return shortMs;
    if (this.pending.startsWith('\x1b') && this.pending.length > 2) {
      const ch = this.pending[1]!;
      if (CONTROL_STRING_INTRODUCERS.has(ch) && ch !== ']') {
        const rest = this.pending.slice(2);
        if (rest.length <= 16 && /^[\x20-\x7e]+$/.test(rest) && !looksLikeControlStringPayload(ch, rest)) {
          return shortMs;
        }
      }
      return longMs;
    }
    return shortMs;
  }

  /**
   * Flush a buffered standalone `\x1b`, bare 2-byte ambiguous Alt prefix (`\x1b]`, `\x1bP`, `\x1b_`,
   * `\x1b^`, `\x1bX`, `\x1b[`, `\x1bO`), stale unterminated control string (preserving any trailing
   * standalone `\x1b`), or stale incomplete CSI sequence after disambiguation delay.
   */
  flushEscape(): TerminalEvent[] {
    if (this.inPaste) return [];
    if (this.discardingCtrlString !== null) {
      const sawEsc = this.discardingCtrlString.sawEsc;
      this.discardingCtrlString = null;
      this.pending = '';
      return sawEsc ? [{ kind: 'key', name: 'escape' }] : [];
    }
    if (this.discardingCsi) {
      this.discardingCsi = false;
      this.pending = '';
      return [];
    }
    if (this.pending.length === 0) return [];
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
    // 8-bit C1 incomplete control string / CSI / SS3 buffered across timeout
    if (this.pending.length > 0) {
      const c0 = this.pending.charCodeAt(0);
      if (c0 === 0x9d || c0 === 0x90 || c0 === 0x9f || c0 === 0x9e || c0 === 0x98 || c0 === 0x9b || c0 === 0x8f) {
        const trailingEsc = this.pending.length > 1 && this.pending.endsWith('\x1b');
        this.pending = '';
        return trailingEsc ? [{ kind: 'key', name: 'escape' }] : [];
      }
    }
    return [];
  }

  feed(chunk: string): TerminalEvent[] {
    const events: TerminalEvent[] = [];
    const isStandalonePasteAbort = this.inPaste && (chunk === '\x03' || chunk === '\x04');
    let data = this.pending + chunk;
    this.pending = '';
    let enteredPasteThisFeed = false;

    const findCtrlStringTerm = (
      str: string,
      fromIndex: number,
      isOsc: boolean,
    ): { readonly endIdx: number; readonly termLen: number } => {
      const bellIdx = isOsc ? str.indexOf('\x07', fromIndex) : -1;
      const st7Idx = str.indexOf('\x1b\\', fromIndex);
      const st8Idx = str.indexOf('\x9c', fromIndex);
      let endIdx = -1;
      let termLen = 0;
      if (bellIdx !== -1) {
        endIdx = bellIdx;
        termLen = 1;
      }
      if (st7Idx !== -1 && (endIdx === -1 || st7Idx < endIdx)) {
        endIdx = st7Idx;
        termLen = 2;
      }
      if (st8Idx !== -1 && (endIdx === -1 || st8Idx < endIdx)) {
        endIdx = st8Idx;
        termLen = 1;
      }
      return { endIdx, termLen };
    };

    const decodeSs3Final = (ch: string): void => {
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
    };

    while (data.length > 0) {
      if (this.discardingCtrlString !== null) {
        const { isOsc, sawEsc } = this.discardingCtrlString;
        if (sawEsc) {
          if (data[0] === '\\') {
            this.discardingCtrlString = null;
            data = data.slice(1);
            continue;
          }
          // Prior trailing ESC was not ST (`\x1b\\`): abort control string and reparse from ESC
          this.discardingCtrlString = null;
          data = `\x1b${data}`;
          continue;
        }
        const { endIdx, termLen } = findCtrlStringTerm(data, 0, isOsc);
        const scanLimit = endIdx === -1 ? data.length : endIdx;
        let abortIdx = -1;
        for (let i = 0; i < scanLimit; i += 1) {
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
          this.discardingCtrlString = null;
          data = data.slice(abortIdx);
          continue;
        }
        if (endIdx !== -1) {
          this.discardingCtrlString = null;
          data = data.slice(endIdx + termLen);
          continue;
        }
        this.discardingCtrlString = { isOsc, sawEsc: data.endsWith('\x1b') };
        break;
      }

      if (this.discardingCsi) {
        let i = 0;
        let finished = false;
        while (i < data.length) {
          const code = data.charCodeAt(i);
          if ((code >= 0x30 && code <= 0x3f) || (code >= 0x20 && code <= 0x2f)) {
            i += 1;
            continue;
          }
          if (code >= 0x40 && code <= 0x7e) {
            this.discardingCsi = false;
            data = data.slice(i + 1);
            finished = true;
            break;
          }
          // Non-CSI byte (e.g. ESC or Ctrl+C) aborts the oversized CSI; reparse from here
          this.discardingCsi = false;
          data = data.slice(i);
          finished = true;
          break;
        }
        if (finished) continue;
        break;
      }

      if (this.inPaste) {
        // Escape hatch: ONLY a standalone Ctrl+C (`\x03`) or Ctrl+D (`\x04`) keystroke
        // (never bytes embedded inside a paste payload) aborts a wedged bracketed paste.
        if (isStandalonePasteAbort && !enteredPasteThisFeed) {
          this.pasteBuf = '';
          this.inPaste = false;
          data = chunk;
          continue;
        }
        const endIdx7 = data.indexOf('\x1b[201~');
        const endIdx8 = data.indexOf('\x9b201~');
        let endIdx = -1;
        let endLen = 0;
        if (endIdx7 !== -1 && (endIdx8 === -1 || endIdx7 <= endIdx8)) {
          endIdx = endIdx7;
          endLen = 6;
        } else if (endIdx8 !== -1) {
          endIdx = endIdx8;
          endLen = 5;
        }
        if (endIdx === -1) {
          // Keep last 5 chars in case end marker (`\x1b[201~` or `\x9b201~`) spans chunks
          const keep = Math.min(5, data.length);
          this.pasteBuf += data.slice(0, data.length - keep).replace(/[\x03\x04]/g, '');
          this.pending = data.slice(data.length - keep);
          break;
        }
        this.pasteBuf += data.slice(0, endIdx).replace(/[\x03\x04]/g, '');
        events.push({ kind: 'paste', text: this.pasteBuf });
        this.pasteBuf = '';
        this.inPaste = false;
        data = data.slice(endIdx + endLen);
        continue;
      }

      if (data.startsWith('\x1b[200~')) {
        this.inPaste = true;
        this.pasteBuf = '';
        enteredPasteThisFeed = true;
        data = data.slice(6);
        continue;
      }

      // 8-bit C1 control introducers (`\x9b` CSI, `\x8f` SS3, `\x9d` OSC, `\x90` DCS, `\x9f` APC, `\x9e` PM, `\x98` SOS)
      const leadCode = data.charCodeAt(0);
      if (leadCode === 0x9d || leadCode === 0x90 || leadCode === 0x9f || leadCode === 0x9e || leadCode === 0x98) {
        const isOsc = leadCode === 0x9d;
        const equiv7Bit = leadCode === 0x9d ? ']' : leadCode === 0x90 ? 'P' : leadCode === 0x9f ? '_' : leadCode === 0x9e ? '^' : 'X';
        const { endIdx, termLen } = findCtrlStringTerm(data, 1, isOsc);
        const scanLimit = endIdx === -1 ? data.length : endIdx;
        let abortIdx = -1;
        for (let i = 1; i < scanLimit; i += 1) {
          const ch = data[i]!;
          const c = ch.charCodeAt(0);
          if (ch === '\x03' || ch === '\x04' || ch === '\x18' || ch === '\x1a') {
            abortIdx = i;
            break;
          }
          if (c >= 0x80 && c <= 0x9f && c !== 0x9c) {
            abortIdx = i;
            break;
          }
          if (ch === '\x1b' && i + 1 < data.length && data[i + 1] !== '\\') {
            abortIdx = i;
            break;
          }
        }
        if (abortIdx !== -1) {
          data = data.slice(abortIdx);
          continue;
        }
        if (endIdx !== -1) {
          data = data.slice(endIdx + termLen);
          continue;
        }
        // If no terminator arrived yet, ensure non-control-string bare C1 bytes followed by plain typing
        // (e.g. `\x9f` then `'ok'`) do not wedge the decoder; drop the bare C1 byte and parse the typing.
        if (data.length > 1) {
          const rest = data.slice(1);
          if (isOsc) {
            let nonOsc = false;
            for (let i = 0; i < rest.length; i += 1) {
              const c = rest[i]!;
              if (c === ';') break;
              if (c >= '0' && c <= '9') continue;
              if (c === '\x1b' && i === rest.length - 1) break;
              nonOsc = true;
              break;
            }
            if (nonOsc) {
              data = rest;
              continue;
            }
          } else if (rest.length <= 16 && /^[\x20-\x7e]+$/.test(rest) && !looksLikeControlStringPayload(equiv7Bit, rest)) {
            data = rest;
            continue;
          }
        }
        if (data.length <= 4096) {
          this.pending = data;
        } else {
          this.discardingCtrlString = { isOsc, sawEsc: data.endsWith('\x1b') };
        }
        break;
      }
      if (leadCode === 0x9b) {
        // 8-bit CSI introducer: route valid/incomplete CSI (or bracketed paste start) through 7-bit CSI parser;
        // drop malformed C1 CSI introducer without leaking parameter bytes or synthetic Escape.
        if (data.startsWith('\x9b200~')) {
          this.inPaste = true;
          this.pasteBuf = '';
          enteredPasteThisFeed = true;
          data = data.slice(5);
          continue;
        }
        if (
          /^\x9b<(\d+);(\d+);(\d+)([Mm])/.test(data)
          || /^\x9b([0-9:;<=>?]*)([\x20-\x2f]*)([\x40-\x7e])/.test(data)
          || /^\x9b[0-9:;<=>?]*[\x20-\x2f]*$/.test(data)
        ) {
          data = `\x1b[${data.slice(1)}`;
          continue;
        }
        data = data.slice(1);
        continue;
      }
      if (leadCode === 0x8f) {
        // 8-bit SS3 introducer
        if (data.length < 2) {
          this.pending = data;
          break;
        }
        const ch = data[1]!;
        const c = ch.charCodeAt(0);
        if (c >= 0x40 && c <= 0x7e) {
          decodeSs3Final(ch);
          data = data.slice(2);
          continue;
        }
        data = data.slice(1);
        continue;
      }

      if (data[0] === '\x1b') {
        // Consume/buffer OSC (`\x1b]...(\x07|\x1b\\|\x9c)`), DCS (`\x1bP...(\x1b\\|\x9c)`), APC (`\x1b_...`),
        // PM (`\x1b^...`), and SOS (`\x1bX...`) terminal response sequences across chunks
        // so late replies never leak into the composer as `Alt+]` + raw text.
        if (
          data.length >= 2
          && (data[1] === ']' || data[1] === 'P' || data[1] === '_' || data[1] === '^' || data[1] === 'X')
        ) {
          const isOsc = data[1] === ']';
          const { endIdx, termLen } = findCtrlStringTerm(data, 2, isOsc);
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
          // Incomplete control string at chunk boundary: buffer up to 4 KiB, then drain until terminator
          // so oversized split control strings never drop parser state and leak live keystrokes.
          if (data.length <= 4096) {
            this.pending = data;
          } else {
            this.discardingCtrlString = { isOsc, sawEsc: data.endsWith('\x1b') };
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
        // Standard, Kitty CSI-u, modifyOtherKeys, or ECMA-48 CSI sequence
        // (parameter bytes 0x30-0x3F, intermediate bytes 0x20-0x2F, final byte 0x40-0x7E)
        const csiMatch = /^\x1b\[([0-9:;<=>?]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(data);
        if (csiMatch) {
          const params = csiMatch[1] ?? '';
          const intermediates = csiMatch[2] ?? '';
          const final = csiMatch[3]!;
          data = data.slice(csiMatch[0].length);

          // Ignore CSI sequences with intermediate bytes (e.g. DECRPM `\x1b[?2026;2$y`, XTVERSION),
          // and private terminal responses (`?`, `>`, `=`, `<`). Focus events (`\x1b[I`, `\x1b[O`) are only noted.
          if (
            intermediates.length > 0
            || params.startsWith('?')
            || params.startsWith('>')
            || params.startsWith('=')
            || params.startsWith('<')
          ) {
            continue;
          }
          if (final === 'I' || final === 'O') {
            this.hasFocus = final === 'I';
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
            // Ignore chords carrying Super (8), Hyper (16), or Meta (32) so OS/WM shortcuts
            // never fall through and trigger unmodified TUI actions.
            if (mod.unsupportedMod) {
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
                const rawCodes = associatedText.split(':');
                if (rawCodes.length > 0 && rawCodes.length <= 256) {
                  let built = '';
                  let allPrintable = true;
                  for (const rawCode of rawCodes) {
                    const cp = Number.parseInt(rawCode, 10);
                    if (!isPrintableCodePoint(cp)) {
                      allPrintable = false;
                      break;
                    }
                    built += String.fromCodePoint(cp);
                  }
                  if (allPrintable) {
                    text = built;
                  }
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
          if (navMod.eventType === '3' || navMod.unsupportedMod) continue;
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
        // Incomplete CSI sequence at end of chunk — buffer up to 512 bytes (covering long CSI-u IME commits)
        // and drain any larger split CSI until its final byte instead of emitting a spurious Escape + leaked params.
        if (data.startsWith('\x1b[') && /^\x1b\[[0-9:;<=>?]*[\x20-\x2f]*$/.test(data)) {
          if (data.length < 512) {
            this.pending = data;
          } else {
            this.discardingCsi = true;
          }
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
          decodeSs3Final(ch);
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

/** Shown at the end of a line about running work, where there is room. */
export interface RunningKey {
  readonly key: string;
  readonly does: string;
}

export interface CompositorHeaderState {
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel?: AutonomyLevel | undefined;
  /** This connection may not change the autonomy level. */
  readonly isLimited?: boolean | undefined;
  readonly keys?: Pick<MainKeys, 'menu' | 'autonomy' | 'fleet'> | undefined;
  readonly gitBranch?: string | undefined;
  /** The chat was given none of its own. Where there is little room, this one goes first. */
  readonly isBranchOfFolder?: boolean | undefined;
  readonly gitDirty?: boolean | undefined;
  readonly activeFleetCount: number;
  readonly pendingApprovals: number;
  readonly queuedCount: number;
  readonly turnRunning: boolean;
  readonly statusMessage?: string | undefined;
  readonly sessionTitle?: string | undefined;
  /** In the chat of the assistant: the color of its figure, and what it does right now. A click on the title opens its list. */
  readonly assistant?: { readonly color?: string | undefined; readonly does: string; readonly doesShort: string } | undefined;
  readonly version?: string | undefined;
  readonly where?: string | undefined;
  readonly contextPercent?: number | undefined;
  /** What the session used since it began, in a few words. */
  readonly conversationTotal?: string | undefined;
  /** How the level acts while the decision model that it needs does not answer. */
  readonly fallbackLevel?: AutonomyLevel | undefined;
  /** The reason for it is a fault: the decision model that is set does not answer. */
  readonly isFallbackFault?: boolean | undefined;
  readonly throbberText?: string | undefined;
  readonly throbberElapsedMs?: number | undefined;
  readonly throbberKey?: RunningKey | undefined;
  readonly failoverNote?: string | undefined;
  /** An agent has pages open, which a click here shows. */
  readonly browser?: { readonly text: string; readonly needsUser: boolean } | undefined;
  readonly pluginLines?: readonly PluginText[] | undefined;
}

export interface FooterHitTarget {
  /** `browser` stands in the header. */
  readonly id: 'autonomy' | 'changes' | 'context' | 'usage' | 'model' | 'palette' | 'fleet' | 'browser';
  readonly row: number;
  readonly startCol: number;
  readonly endCol: number;
}

export interface ModalScreenHitTarget extends PlaceOnScreen {
  readonly width: number;
  readonly height: number;
}

export interface SlashCompletionItem {
  readonly command: string;
  readonly summary: string;
}

export interface SlashCompletionOverlayState {
  readonly items: readonly SlashCompletionItem[];
  readonly selectedIndex: number;
  /** How many there are, when that is more than the list holds by now. */
  readonly count?: string | undefined;
  /** What is going on, or what went wrong. */
  readonly note?: string | undefined;
}

export interface CompositorModalState {
  readonly kind: 'picker' | 'shortcuts' | 'surface';
  readonly title: string;
  readonly placeholder?: string | undefined;
  readonly query: string;
  readonly items: readonly PickerItem[];
  readonly selectedIndex: number;
  readonly bodyLines?: readonly string[] | undefined;
  /** The card that all this is about. */
  readonly approvalId?: string | undefined;
  readonly surfaceLayer?: SurfaceLayer | undefined;
}

/** One line above the message. Where it is too long, `text` is shortened and `end` stays. */
export type TroubleLine = string | { readonly text: string; readonly end: string };

export interface CompositorSearchState {
  readonly active: boolean;
  readonly query: string;
  readonly matchIndex: number;
  /** Rows that hide what is searched for; each is a match as well. */
  readonly closedRows?: { has(line: Line): boolean } | undefined;
  /** How many closed rows may still be opened to show the match the search went to. */
  readonly rowsToOpen?: number | undefined;
}

/** The row over the message box for a secret the agent asks for. */
export interface SecretPromptRow {
  readonly title: string;
  readonly text: string;
  /** Where the cursor stands in `text`, when that is what is typed. */
  readonly cursor?: number | undefined;
  readonly controls: ReadonlyArray<{ readonly id: string; readonly key: string; readonly label: string }>;
  /** Whether the person types into it at the moment. */
  readonly inField: boolean;
}

export interface CompositorRenderState {
  readonly header: CompositorHeaderState;
  readonly splash: SplashOptions;
  readonly transcriptLines: readonly TranscriptRow[];
  /** Which message or note each of them belongs to. Asked for only while somebody has scrolled up. */
  readonly transcriptBlocks?: (() => readonly BlockStart[]) | undefined;
  readonly composer: ComposerBuffer;
  /** Shown in the empty message box, where Tab takes it over. */
  readonly nextMessage?: string | undefined;
  readonly pendingApproval?: ApprovalRecord | undefined;
  /** The name of the chat it comes from, when that is another one. */
  readonly askedIn?: string | undefined;
  /** What other chats ask. A click on its row or a key opens one. */
  readonly otherCards?: ReadonlyArray<{ readonly id: string; readonly chat: string; readonly asks: string }> | undefined;
  /** The reason why it is denied is typed now. */
  readonly isDenying?: boolean | undefined;
  /** Which question of the card is being asked. */
  readonly questionIndex?: number | undefined;
  readonly secretPrompt?: SecretPromptRow | undefined;
  readonly queued: readonly QueuedMessageRecord[];
  readonly waitsWhilePaused?: boolean | undefined;
  /** What the assistant has written while another chat is open. */
  readonly assistantNews?: { readonly name: string; readonly color?: string | undefined; readonly text: string; readonly needsUser: boolean; readonly unread: number } | undefined;
  readonly fleetPaneOpen: boolean;
  readonly fleetNodes: ReadonlyArray<Omit<FleetNodeRecord, 'status'> & { readonly status: FleetNodeRecord['status'] | 'paused' }>;
  readonly pluginWidgets?: readonly PluginText[] | undefined;
  /** What stays wrong until somebody does something, and what to do: why no message can be sent now, for example. */
  readonly troubles?: readonly TroubleLine[] | undefined;
  /** What GoodVibes works on for long, apart from replies. */
  readonly waiting?: { readonly text: string; readonly key?: RunningKey | undefined } | undefined;
  readonly modal?: CompositorModalState | null | undefined;
  readonly search?: CompositorSearchState | undefined;
  readonly slashCompletions?: SlashCompletionOverlayState | undefined;
  readonly keybindings?: KeybindingsManager | undefined;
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
  /** The rows of the transcript from this one on have other numbers from now on. */
  readonly onRowsMoved?: ((from: number, by: number) => void) | undefined;
}

export interface CursorPosition {
  readonly row: number; // 1-based terminal row
  readonly col: number; // 1-based terminal col
  readonly visible: boolean;
}

export interface ScreenFrame {
  readonly rows: string[];
  readonly grid: TerminalBuffer;
  readonly historyLines: TranscriptRows;
  readonly transcriptStartRow: number;
  readonly transcriptHeight: number;
  readonly scrollTop: number;
  readonly cols: number;
  readonly height: number;
  readonly cursor: CursorPosition;
  readonly scrollOffset: number;
  readonly maxScrollOffset: number;
  readonly searchMatchCount: number;
  /** Not all of the chat was searched yet. */
  readonly searchGoesOn?: boolean | undefined;
  /** The row of `historyLines` the search is at. */
  readonly searchRow?: number | undefined;
  /** What is said below the chat for some seconds is so long that it takes rows from the chat. */
  readonly isSaidInRows: boolean;
  readonly footerTargets?: readonly FooterHitTarget[] | undefined;
  readonly modalHitTargets?: readonly ModalScreenHitTarget[] | undefined;
  /** Approval ID whose full approval bar (header, detail, and action row) is unobstructed and visible on screen. */
  readonly visibleApprovalId?: string | undefined;
}

/** Where a search finds its text, whatever its case (safe for length-changing Unicode case folds like `İ` -> `i\u0307`). */
function searchHits(plain: string, query: string): ReadonlyArray<{ readonly start: number; readonly end: number }> {
  const qLower = query.toLowerCase();
  if (!qLower) return [];

  let lower = '';
  const charStarts: number[] = [];
  const charEnds: number[] = [];
  let offset = 0;
  for (const g of segmentGraphemes(plain)) {
    const gLower = g.toLowerCase();
    for (let k = 0; k < gLower.length; k += 1) {
      charStarts.push(offset);
      charEnds.push(offset + g.length);
    }
    lower += gLower;
    offset += g.length;
  }

  const matches: Array<{ readonly start: number; readonly end: number }> = [];
  let pos = 0;
  while (pos < lower.length) {
    const hit = lower.indexOf(qLower, pos);
    if (hit === -1) break;
    const origStart = charStarts[hit]!;
    const origEnd = charEnds[hit + qLower.length - 1]!;
    if (matches.length === 0 || origStart >= matches[matches.length - 1]!.end) {
      matches.push({ start: origStart, end: origEnd });
    }
    pos = hit + qLower.length;
  }
  return matches;
}

/** A transcript row with what a search found in it marked, and the rest in its own colors. */
function highlightSearchCells(line: Line, query: string, isCurrentMatch: boolean, tokens: TuiThemeTokens): Line {
  const hits = searchHits(line.map((c) => c.char).join(''), query);
  if (hits.length === 0) return line;
  const mark = isCurrentMatch
    ? { fg: tokens.selectedListItemText, bg: tokens.warning, bold: true, dim: false }
    : { fg: tokens.selectedListItemText, bg: tokens.textMuted, dim: false };
  let at = 0;
  return line.map((cell) => {
    // The second half of a wide character has no text of its own and goes with the first.
    const from = cell.char === '' ? at - 1 : at;
    at += cell.char.length;
    return hits.some((h) => from >= h.start && from < h.end) ? { ...cell, ...mark } : cell;
  });
}

/** The same on a row as text, which has no colors left but the marks. */
function highlightSearchRow(line: string, query: string, isCurrentMatch: boolean, noColor: boolean): string {
  const plain = stripAnsi(line);
  const matches = searchHits(plain, query);
  if (matches.length === 0) return line;

  const open = noColor ? '[' : (isCurrentMatch ? '\x1b[1;30;43m' : '\x1b[7m');
  const close = noColor ? ']' : '\x1b[0m';
  let out = '';
  let last = 0;
  for (const m of matches) {
    out += plain.slice(last, m.start);
    out += `${open}${plain.slice(m.start, m.end)}${close}`;
    last = m.end;
  }
  out += plain.slice(last);
  return out;
}

/** So many lines and so many widgets of plugins stand under the chat. All of them stand on the page of the plugins. */
const MAX_PLUGIN_TEXTS_BELOW = 2;

/** A row of the card between its head and its answers. */
interface ApprovalRow {
  readonly text: string;
  readonly kind: 'summary' | 'detail' | 'added' | 'removed' | 'network-isolated' | 'network-unavailable';
}

let lastChange: { readonly text: string; readonly rows: readonly ChangeRow[] } | undefined;

/** What a change takes out and puts in, without the lines around it. Kept, as the card is drawn over and over. */
function changedRowsOf(text: string): readonly ChangeRow[] {
  if (lastChange?.text !== text) lastChange = { text, rows: changeRows(text).filter(({ kind }) => kind !== 'context' && kind !== 'hunk') };
  return lastChange.rows;
}

function singleLine(text: string): string {
  return sanitizeDisplayText(text);
}

function sanitizeInputPreview(text: string): string {
  return stripAllAnsi(text).replace(/[\r\n\t]+/g, ' ');
}

const AUTONOMY_ORDER: readonly AutonomyLevel[] = ['off', 'low', 'medium', 'high', 'max', 'yolo'];

function autonomyBarColor(level: AutonomyLevel | undefined, tokens: TuiThemeTokens, spinnerTick: number): string {
  switch (level) {
    case 'off': return tokens.info;
    case 'low': return tokens.primary;
    case 'medium': return tokens.accent;
    case 'high': return tokens.warning;
    case 'max': return '#f5a97a';
    case 'yolo': return spinnerTick % 2 === 0 ? tokens.error : '#ff4fd8';
    default: return tokens.primary;
  }
}

function renderKeycapPill(label: string, tokens: TuiThemeTokens, colorOn: boolean): string {
  if (!colorOn) return `[${label}]`;
  return `${hexToBgSgr(tokens.backgroundElement)}${hexToFgSgr(tokens.text)} ${label} \x1b[0m`;
}

/**
 * Render a user prompt message as a sleek borderless tinted card matching `main-tui-cockpit.png`:
 * col 2 `┃` in theme `secondary` (`╻`/`╹` on cap rows), cols `3..cols-3` filled with
 * `backgroundElement` (`▄`/`▀` half-row caps), clean indented text starting at col 5.
 */
export function renderUserMessageCard(
  text: string,
  colsRaw: number,
  theme: TuiThemePalette,
  noColor = false,
): string[] {
  const { top, bottom, draw } = messageCard(colsRaw, theme, noColor);
  return [...top, ...draw(text).map((row) => row.text), ...bottom];
}

/** Screen columns left of the text of a card. */
const CARD_TEXT_AT = 5;

interface CardRow {
  readonly text: string;
  /** What a copy of a line that takes several rows puts between this one and the one before; `undefined` on its first. */
  readonly join?: string | undefined;
  readonly isWrapped: boolean;
  readonly width: number;
}

function messageCard(colsRaw: number, theme: TuiThemePalette, noColor: boolean) {
  const cols = clampTerminalDimension(colsRaw, 1);
  const tokens = getThemeTokens(theme);
  const fillWidth = Math.max(1, cols - 5);
  const innerWidth = Math.max(1, fillWidth - 4);
  const colorOn = !noColor && Boolean(theme.accent);
  const barFg = hexToFgSgr(tokens.secondary);
  const capFillFg = hexToFgSgr(tokens.backgroundElement);
  const fill = `${hexToBgSgr(tokens.backgroundElement)}${hexToFgSgr(tokens.text)}`;
  const place = (line: string): string =>
    (colorOn ? `  ${barFg}┃\x1b[0m${fill}  ${fitDisplayWidth(line, innerWidth)}  \x1b[0m` : `  ┃  ${line}`);
  const cap = (corner: string, edge: string): string => (colorOn ? `  ${barFg}${corner}\x1b[0m${capFillFg}${edge.repeat(fillWidth)}\x1b[0m` : '');
  const draw = (text: string): CardRow[] => stripAllAnsi(text).replace(/\r\n?/g, '\n').split('\n').flatMap((raw): CardRow[] => {
    const parts = colorOn
      // Where a row ends within an address, only its line ends: the card goes on in its color.
      ? wrapAnsiLineDetailed(linkedText(raw), innerWidth).map((part) => ({ ...part, text: part.text.replaceAll('\x1b[0m', '\x1b[24m') }))
      : wrapAnsiLineDetailed(raw, innerWidth);
    if (parts.length <= 1) return [{ text: place(parts[0]?.text ?? ''), isWrapped: false, width: 0 }];
    return parts.map((part, i) => ({
      text: place(part.text), isWrapped: true, width: getDisplayWidth(part.text), ...(i > 0 ? { join: part.wrapJoin ?? '' } : {}),
    }));
  });
  return { cols, innerWidth, top: [cap('╻', '▄')], bottom: [cap('╹', '▀'), ...(colorOn ? [''] : [])], draw };
}

/** The user's message as rows of the transcript. A long one is drawn piece by piece, as it comes on the screen. */
export function userMessageRows(text: string, colsRaw: number, theme: TuiThemePalette, noColor: boolean, key: string): TranscriptRow[] {
  const { cols, innerWidth, top, bottom, draw } = messageCard(colsRaw, theme, noColor);
  const rows = (piece: string): DrawnRow[] => draw(piece).map(({ text: row, join, isWrapped, width }) => {
    if (!isWrapped) return row;
    // A line over several rows is copied as the one line it is.
    const line = computeWrappedTranscriptRows(row, cols)[0]!.line.map((cell, at) => (at >= CARD_TEXT_AT + width ? { ...cell, chrome: true } : cell));
    if (join !== undefined && line[CARD_TEXT_AT]) line[CARD_TEXT_AT] = { ...line[CARD_TEXT_AT], wrapJoin: join };
    return line;
  });
  return [...top, ...(isLongText(text) ? textGroups(text, key, { cols, width: innerWidth }, rows) : rows(text)), ...bottom];
}

/**
 * Pure frame builder: computes the exact full-screen row array, bottom-aligned viewport,
 * search highlights, centered vaporwave splash, 1-row gradient header, borderless tinted
 * surface composer, keycap status bar with Autonomy Slider, and dimmed borderless modals.
 */
export function buildScreenFrame(
  colsRaw: number,
  heightRaw: number,
  state: CompositorRenderState,
  scrollOffsetRaw: number,
  spinnerTick = 0,
  transcript = new TranscriptRows(),
  /** Somebody scrolls down: when it only turns out now how many rows something takes, the first row on the screen stays there. */
  keepsTop = false,
): ScreenFrame {
  const cols = clampTerminalDimension(colsRaw, 1);
  const height = clampTerminalDimension(heightRaw, 1);
  const theme = state.theme;
  const noColor = Boolean(state.noColor || !theme.accent);
  const colorOn = !noColor;
  const tokens = getThemeTokens(theme);

  const fg = (hex: string, opts?: { readonly bold?: boolean | undefined; readonly dim?: boolean | undefined }): string =>
    colorOn ? hexToFgSgr(hex, opts) : '';
  const bg = (hex: string): string => (colorOn ? hexToBgSgr(hex) : '');
  const rst = colorOn ? '\x1b[0m' : '';

  // 1. Build 1-Row Gradient Header + 1 Blank Gap Row (NO horizontal rule — matches main-tui-cockpit.png)
  const brandWord = paintGradientText('GoodVibes', tokens.brand, tokens.brandEnd, { bold: true, noColor });
  const versionStr = sanitizeDisplayText(state.header.version ?? state.splash.version ?? GOODVIBES_VERSION);
  const safeTitle = state.header.sessionTitle ? sanitizeDisplayText(state.header.sessionTitle) : '';
  const whereText = state.header.failoverNote
    ? sanitizeDisplayText(state.header.failoverNote)
    : sanitizeDisplayText(state.header.where ?? 'this computer');
  const lowerWhere = whereText.toLowerCase();
  const isOnlineHost = !state.header.failoverNote && lowerWhere.endsWith('· online');
  const isWarningHost = !state.header.failoverNote && (lowerWhere.endsWith('· sleeping') || lowerWhere.endsWith('· waking') || lowerWhere.endsWith('· reconnecting'));
  const rightStr = state.header.failoverNote
    ? `${fg(tokens.warning, { bold: true })}▲ ${whereText}${rst}`
    : isOnlineHost
      ? `${fg(tokens.success)}●${rst} ${fg(tokens.textFaint)}${whereText}${rst}`
      : isWarningHost
        ? `${fg(tokens.warning)}◐${rst} ${fg(tokens.textFaint)}${whereText}${rst}`
        : `${fg(tokens.textFaint)}${whereText}${rst}`;
  const { browser } = state.header;
  const browserStr = browser
    ? `${fg(browser.needsUser ? tokens.warning : tokens.info, { bold: browser.needsUser })}${colorOn ? '\x1b[4m' : ''}${browser.text}${rst}`
    : '';
  const browserWidth = browser ? getDisplayWidth(browser.text) : 0;
  const widthOf = (parts: readonly string[]): number => getDisplayWidth(stripAnsi(parts.join('  ')));

  const leftBase = ` ${brandWord} ${fg(tokens.textFaint)}${versionStr}${rst}`;
  const leftBaseWidth = 1 + 'GoodVibes'.length + 1 + getDisplayWidth(versionStr);
  // Where not everything has room, the way to the browser goes before the name of the computer.
  const rightParts = (browser ? [[browserStr, rightStr], [browserStr]] : [[rightStr]])
    .find((parts) => cols - leftBaseWidth - widthOf(parts) - 2 >= 2) ?? [];
  const rightWidth = widthOf(rightParts);
  const availableTitleWidth = cols - leftBaseWidth - rightWidth - 6;
  const { assistant } = state.header;
  const shownTitle = safeTitle && availableTitleWidth >= 8 ? truncateDisplay(safeTitle, availableTitleWidth) : '';
  const roomForDoes = availableTitleWidth - getDisplayWidth(shownTitle) - 3;
  const doesNow = sanitizeDisplayText((getDisplayWidth(assistant?.does ?? '') <= roomForDoes ? assistant?.does : assistant?.doesShort) ?? '');
  const does = shownTitle && doesNow && roomForDoes >= 6 ? ` · ${truncateDisplay(doesNow, roomForDoes)}` : '';
  const titlePart = shownTitle
    ? `  ${assistant ? fg(assistant.color ? readableOn(tokens.backgroundPanel, assistant.color) : tokens.text, { bold: true }) : fg(tokens.textMuted)}${shownTitle}${rst}${does ? `${fg(tokens.textMuted)}${does}${rst}` : ''}`
    : '';
  const leftFull = `${leftBase}${titlePart}`;
  const leftFullWidth = getDisplayWidth(stripAnsi(leftFull));
  const headerGap = cols - leftFullWidth - rightWidth - 2;
  const headerRow1 = rightParts.length > 0
    ? fitDisplayWidth(`${leftFull}${' '.repeat(headerGap)}${rightParts.join('  ')}  `, cols)
    : fitDisplayWidth(leftFull, cols);
  const browserAt = browser && rightParts.length > 0 ? leftFullWidth + headerGap : undefined;
  const headerRows = [headerRow1, ' '.repeat(cols)];

  // 2. Build Pre-Composer Bars (fleet drawer, approval bar, queued tray, live throbber)
  const searchBarHeight = state.search?.active ? 1 : 0;
  const useComposerPadRows = height > 15;
  const composerChromeRows = 2 + (useComposerPadRows ? 2 : 0); // top cap + bottom cap + optional top/bottom pad
  const hasLiveThrobber = Boolean((state.header.turnRunning || state.header.throbberText) && !state.pendingApproval);

  const wrapApprovalText = (raw: string, width: number): string[] => {
    const safeW = Math.max(6, width);
    const out: string[] = [];
    for (const part of raw.split(/\r\n?|\n/)) {
      const clean = sanitizeDisplayText(part);
      if (!clean) continue;
      for (const seg of wrapAnsiLine(clean, safeW)) {
        out.push(seg);
      }
    }
    return out;
  };

  // Pre-build the approval bar so `fleetBudget` accounts for its exact wrapped height.
  const approvalBarRows: string[] = [];
  let approvalActionRowCount = 0;
  let approvalHorizontallyComplete = false;
  if (state.pendingApproval) {
    const a = state.pendingApproval;
    const fillW = Math.max(10, cols - 5);
    const innerW = Math.max(6, fillW - 4);
    const availW = colorOn ? innerW : Math.max(6, cols - 5);
    const safeRisk = singleLine(approvalKind(a));
    const safeTool = singleLine(a.toolName);
    const isHighRisk = a.riskClass === 'admin' || a.riskClass === 'exec';
    const barHex = isHighRisk ? tokens.error : tokens.warning;
    const barFg = fg(barHex);
    const elemBg = bg(tokens.backgroundElement);
    const riskFg = fg(readableOn(tokens.backgroundElement, barHex), { bold: true });

    // The kind stands before the tool, so a long name of a tool can't push it off the screen.
    const riskBadge = `[${safeRisk}]`;
    const cardTitle = a.askedBy ? `${singleLine(a.askedBy)} asks` : 'Approval';
    const fullHeaderPrefixPlain = colorOn ? `▲ ${cardTitle} ${riskBadge}: ` : `${cardTitle} ${riskBadge}: `;
    const compactHeaderPrefixPlain = `${riskBadge} `;
    const minToolCols = Math.min(getDisplayWidth(safeTool), 4);
    const useCompactHeader = availW < getDisplayWidth(fullHeaderPrefixPlain) + minToolCols;
    const activePrefixWidth = getDisplayWidth(useCompactHeader ? compactHeaderPrefixPlain : fullHeaderPrefixPlain);
    const toolBudget = Math.max(0, availW - activePrefixWidth);
    const shownTool = toolBudget > 0 ? truncateDisplay(safeTool, toolBudget) : '';
    const row1Styled = useCompactHeader
      ? `${riskFg}${riskBadge}${rst} ${fg(tokens.text, { bold: true })}${shownTool}${rst}`
      : `${riskFg}▲ ${cardTitle} ${riskBadge}:${rst} ${fg(tokens.text, { bold: true })}${shownTool}${rst}`;
    const row1Inner = fitDisplayWidth(row1Styled, innerW);
    const row1PlainLine = useCompactHeader
      ? fitDisplayWidth(`  ┃  ${riskBadge} ${shownTool}`, cols)
      : fitDisplayWidth(`  ┃  ${cardTitle} ${riskBadge}: ${shownTool}`, cols);
    const renderedHeaderPlain = stripAnsi(colorOn ? row1Inner : row1PlainLine);
    const approvalHeaderVisible =
      renderedHeaderPlain.includes(riskBadge)
      && (safeTool.length === 0 || (toolBudget >= Math.min(getDisplayWidth(safeTool), 3) && shownTool.length > 0 && renderedHeaderPlain.includes(shownTool)));

    const maxBodyLines = height <= 16
      ? 2
      : Math.min(a.change ? 14 : 8, Math.max(3, Math.floor((height - headerRows.length - composerChromeRows - 7) / 2)));
    const summaryWrapped = wrapApprovalText(approvalSummary(a), availW);
    const asker = askerElsewhere(a);
    const detailText = [
      state.askedIn ? `Asked in: ${singleLine(state.askedIn)} · Esc puts it away` : '',
      a.detail?.trim() ? `${approvalDetailLabel(a.detailKind)}: ${a.detail}` : '',
      asker && !state.askedIn ? `Asked in: ${asker}` : '',
      a.folder ? `Folder: ${a.folder}` : '',
      approvalReasonText(a) ?? '',
    ].filter(Boolean).join('\n');
    const changeTitle = approvalChangeTitle(a);
    const changedRows = a.change ? changedRowsOf(a.change.text) : [];
    const detailWrapped: ApprovalRow[] = [
      ...wrapApprovalText(detailText, availW).map((text): ApprovalRow => ({ text, kind: 'detail' })),
      ...(changeTitle ? [{ text: truncateDisplay(singleLine(changeTitle), availW), kind: 'detail' } as const] : []),
      // No more of them than the card has lines.
      ...changedRows.slice(0, maxBodyLines + 1).map(({ kind, sign, text }): ApprovalRow => ({
        text: truncateDisplay(`${sign}${sign && ' '}${stripAllAnsi(text).trimEnd()}`, availW),
        kind: kind === 'added' || kind === 'removed' ? kind : 'detail',
      })),
    ];
    const hasDetail = detailWrapped.length > 0;
    const networkKind: 'network-isolated' | 'network-unavailable' | null = a.networkIsolated
      ? 'network-isolated'
      : a.networkIsolationUnavailable
        ? 'network-unavailable'
        : null;
    const networkNoticeText = approvalNetworkText(a);
    const networkWrapped = networkNoticeText ? wrapApprovalText(networkNoticeText, availW) : [];
    const hasNetwork = networkWrapped.length > 0;

    const coversWrapped = a.covers ? wrapApprovalText(`Longer answers cover: ${a.covers}`, availW) : [];
    const shownCovers = maxBodyLines > 2 ? coversWrapped.slice(0, 1) : [];
    const bodyBudget = maxBodyLines - shownCovers.length;

    const reservedForNetwork = hasNetwork
      ? Math.min(networkWrapped.length, bodyBudget <= 2 ? 1 : Math.min(2, Math.max(1, bodyBudget - (hasDetail ? 2 : 1))))
      : 0;
    const remainingAfterNetwork = Math.max(1, bodyBudget - reservedForNetwork);
    const summaryBudget = hasDetail
      ? Math.min(summaryWrapped.length, Math.max(1, Math.min(2, remainingAfterNetwork - 1)))
      : Math.min(summaryWrapped.length, remainingAfterNetwork);
    const detailBudget = Math.max(0, remainingAfterNetwork - summaryBudget);

    // A question card lists the question and its options where the summary would be.
    const questionIndex = state.questionIndex ?? 0;
    const question = a.questions?.[questionIndex];
    const questionWrapped = question
      ? wrapApprovalText(formatQuestionLines(a, questionIndex, inOneLine).join('\n'), availW)
      : undefined;
    const shownSummary = (questionWrapped ?? summaryWrapped).slice(0, questionWrapped ? remainingAfterNetwork : summaryBudget);
    const shownDetail = detailWrapped.slice(0, detailBudget);
    const shownNetwork = networkWrapped.slice(0, reservedForNetwork);
    const truncatedAny =
      (questionWrapped ?? summaryWrapped).length > shownSummary.length
      || detailWrapped.length > shownDetail.length
      || networkWrapped.length > shownNetwork.length
      || coversWrapped.length > shownCovers.length;

    const bodyEntries: ApprovalRow[] = [
      ...shownSummary.map((text) => ({ text, kind: 'summary' as const })),
      ...shownDetail,
      ...(networkKind ? shownNetwork.map((text) => ({ text, kind: networkKind })) : []),
    ];
    let approvalTruncationVisible = true;
    if (truncatedAny && bodyEntries.length > 0) {
      const moreSuffix = availW >= 22 ? ' … [d] full detail' : availW >= 12 ? ' … [d]' : '…[d]';
      const suffixW = getDisplayWidth(moreSuffix);
      approvalTruncationVisible = availW >= suffixW;
      const last = bodyEntries[bodyEntries.length - 1]!;
      const avail = Math.max(0, availW - suffixW);
      bodyEntries[bodyEntries.length - 1] = {
        text: `${avail > 0 ? truncateDisplay(last.text, avail) : ''}${moreSuffix}`,
        kind: last.kind,
      };
    }
    bodyEntries.push(...shownCovers.map((text) => ({ text, kind: 'summary' as const })));

    if (question || state.isDenying) {
      bodyEntries.push(...wrapApprovalText(question ? QUESTION_HINT : 'Write why, or what to do instead. Enter denies it, Esc goes back.', availW).map((text) => ({ text, kind: 'summary' as const })));
    }

    // Only the answers the card offers get a button; a question is answered by typing.
    const choices = question || state.isDenying ? [] : approvalChoices(a);
    const onceAction = choices.includes('once')
      ? [{ key: 'y', label: 'once', color: tokens.success }]
      : [];
    const lastingActions = [
      ...(a.networkIsolated && choices.includes('once') ? [{ key: 'o', label: 'once (online)', color: tokens.success }] : []),
      ...(choices.includes('session') ? [{ key: 'a', label: state.askedIn ? 'that chat' : 'this chat', color: tokens.primary }] : []),
      ...(choices.includes('workspace') ? [{ key: 'w', label: state.askedIn ? 'that project' : 'this project', color: tokens.primary }] : []),
      ...(choices.includes('always') ? [{ key: 'A', label: 'always', color: tokens.primary }] : []),
      ...(a.takesWhy && !question && !state.isDenying ? [{ key: 'N', label: 'deny with a reason', color: tokens.error }] : []),
    ];
    const denyAndDetails = state.isDenying ? [] : [
      ...(question ? [] : [{ key: 'n', label: 'deny', color: tokens.error }]),
      // A typed answer may begin with any letter, so its card names a key that types nothing.
      { key: question?.allowText ? `${ALT_KEY}+D` : 'd', label: 'details', color: tokens.textMuted },
    ];
    const allActions = [...onceAction, ...lastingActions, ...denyAndDetails];
    const styledActions = (actions: typeof allActions): string =>
      actions.map((act) => `${renderKeycapPill(act.key, tokens, colorOn)} ${fg(act.color)}${act.label}${rst}`).join('  ');
    const plainActions = (actions: typeof allActions): string =>
      actions.map((act) => `[${act.key}] ${act.label}`).join('  ');
    const singleActionStyled = styledActions(allActions);
    const wrappedActionRows = [[...onceAction, ...denyAndDetails], lastingActions].filter((row) => row.length > 0);
    const singleActionPlain = plainActions(allActions);

    const renderedActionLines: string[] = [];
    if (colorOn) {
      approvalBarRows.push(fitDisplayWidth(`  ${barFg}╻${'▄'.repeat(fillW)}${rst}`, cols));
      approvalBarRows.push(fitDisplayWidth(`  ${barFg}┃${rst}${elemBg}  ${row1Inner}  ${rst}`, cols));
      for (const entry of bodyEntries) {
        const lineColor = entry.kind === 'detail'
          ? fg(tokens.text)
          : entry.kind === 'added'
            ? fg(readableOn(tokens.backgroundElement, tokens.success))
          : entry.kind === 'removed'
            ? fg(readableOn(tokens.backgroundElement, tokens.error))
          : entry.kind === 'network-isolated'
            ? fg(tokens.primary)
            : entry.kind === 'network-unavailable'
              ? fg(tokens.warning, { bold: true })
              : fg(tokens.textMuted);
        const bodyInner = fitDisplayWidth(`${lineColor}${entry.text}${rst}`, innerW);
        approvalBarRows.push(fitDisplayWidth(`  ${barFg}┃${rst}${elemBg}  ${bodyInner}  ${rst}`, cols));
      }
      const actionInners = getDisplayWidth(stripAnsi(singleActionStyled)) <= innerW
        ? [fitDisplayWidth(singleActionStyled, innerW)]
        : wrappedActionRows.map((row) => fitDisplayWidth(styledActions(row), innerW));
      for (const actInner of actionInners) {
        const line = fitDisplayWidth(`  ${barFg}┃${rst}${elemBg}  ${actInner}  ${rst}`, cols);
        approvalBarRows.push(line);
        renderedActionLines.push(stripAnsi(line));
      }
      approvalActionRowCount = actionInners.length;
    } else {
      approvalBarRows.push(row1PlainLine);
      for (const entry of bodyEntries) {
        approvalBarRows.push(fitDisplayWidth(`  ┃  ${entry.text}`, cols));
      }
      const actionPlains = getDisplayWidth(singleActionPlain) <= availW
        ? [singleActionPlain]
        : wrappedActionRows.map(plainActions);
      for (const actPlain of actionPlains) {
        const line = fitDisplayWidth(`  ┃  ${actPlain}`, cols);
        approvalBarRows.push(line);
        renderedActionLines.push(stripAnsi(line));
      }
      approvalActionRowCount = actionPlains.length;
    }

    const joinedActionsPlain = renderedActionLines.join('\n');
    const hasActionButton = (key: string, label: string): boolean =>
      joinedActionsPlain.includes(`${key}  ${label}`) || joinedActionsPlain.includes(`[${key}] ${label}`);
    const approvalActionsVisible =
      [...onceAction, ...denyAndDetails].every((act) => hasActionButton(act.key, act.label));
    approvalHorizontallyComplete =
      approvalHeaderVisible && approvalTruncationVisible && approvalActionsVisible;
  }

  const pluginWidgetRowsCount = Math.min(MAX_PLUGIN_TEXTS_BELOW, state.pluginWidgets?.length ?? 0);
  // Between the output and what is running stands an empty row. A low window keeps it for the output.
  const emptyRows = (hasLiveThrobber || state.waiting) && useComposerPadRows ? 1 : 0;
  const otherCards = state.otherCards ?? [];
  const otherCardRows = otherCards.slice(0, height <= 16 ? 1 : 3);
  const reservedNonFleetFooterPre = emptyRows + approvalBarRows.length + otherCardRows.length + (state.queued.length > 0 ? 1 : 0) + (state.assistantNews ? 1 : 0) + (hasLiveThrobber ? 1 : 0) + (state.secretPrompt ? 1 : 0) + (state.troubles?.length ?? 0) + (state.waiting ? 1 : 0) + pluginWidgetRowsCount;
  const footerPreRows: string[] = emptyRows > 0 ? [' '.repeat(cols)] : [];
  /** Rows of them that open something when they are clicked. */
  const openingRows: Array<{ readonly id: string; readonly offset: number }> = [];

  if (state.fleetPaneOpen) {
    const fleetBudget = height - headerRows.length - 1 - reservedNonFleetFooterPre - searchBarHeight - (composerChromeRows + 1) - 1;
    const fillW = Math.max(10, cols - 5);
    const innerW = Math.max(6, fillW - 4);
    if (fleetBudget >= 3) {
      const barFg = fg(tokens.primary);
      const panelBg = bg(tokens.backgroundPanel);
      const capFg = fg(tokens.backgroundPanel);
      if (colorOn) footerPreRows.push(fitDisplayWidth(`  ${barFg}╻${rst}${capFg}${'▄'.repeat(fillW)}${rst}`, cols));
      const runCount = state.fleetNodes.filter((n) => n.status === 'running').length;
      const hdrLeft = `${fg(tokens.primary, { bold: true })}✦ Fleet${rst}  ${fg(tokens.textFaint)}${runCount} running${runCount < state.fleetNodes.length ? ` · ${state.fleetNodes.length - runCount} waiting` : ''}${rst}`;
      const fleetKey = state.header.keys?.fleet ?? 'F2';
      const hdrRight = fleetKey ? `${renderKeycapPill(fleetKey, tokens, colorOn)} ${fg(tokens.textFaint)}close${rst}` : '';
      const hdrGap = innerW - getDisplayWidth(stripAnsi(hdrLeft)) - getDisplayWidth(stripAnsi(hdrRight));
      const hdr = hdrGap >= 2 ? `${hdrLeft}${' '.repeat(hdrGap)}${hdrRight}` : fitDisplayWidth(hdrLeft, innerW);
      openingRows.push({ id: 'agent:', offset: footerPreRows.length });
      footerPreRows.push(fitDisplayWidth(colorOn ? `  ${barFg}┃${rst}${panelBg}  ${fitDisplayWidth(hdr, innerW)}  ${rst}` : `  ┃  Fleet`, cols));
      if (state.fleetNodes.length === 0) {
        const emptyRow = fitDisplayWidth(`${fg(tokens.textFaint)}No agent is at work.${rst}`, innerW);
        footerPreRows.push(fitDisplayWidth(colorOn ? `  ${barFg}┃${rst}${panelBg}  ${emptyRow}  ${rst}` : `  ┃  No agent is at work.`, cols));
      } else {
        const maxFleetRows = Math.min(4, Math.max(1, fleetBudget - 3));
        const isEachShown = state.fleetNodes.length <= maxFleetRows;
        for (const n of state.fleetNodes.slice(0, isEachShown ? maxFleetRows : Math.max(1, maxFleetRows - 1))) {
          const dot = n.status === 'running'
            ? `${fg(tokens.success)}●${rst}`
            : n.status === 'error'
              ? `${fg(tokens.error)}✕${rst}`
              : `${fg(tokens.textFaint)}○${rst}`;
          const content = fitDisplayWidth(
            `${dot} ${fg(tokens.text, { bold: n.status === 'running' })}${singleLine(n.label)}${rst}  ${fg(tokens.brand)}${singleLine(n.driverId ? nameOfProgram(n.driverId) : AGENT_WORDS[n.kind])}${rst}  ${fg(tokens.textFaint)}${singleLine(stateWords(n.status))}${rst}`,
            innerW,
          );
          openingRows.push({ id: `agent:${n.id}`, offset: footerPreRows.length });
          footerPreRows.push(fitDisplayWidth(colorOn ? `  ${barFg}┃${rst}${panelBg}  ${content}  ${rst}` : `  ┃  ${singleLine(n.label)} [${singleLine(stateWords(n.status))}]`, cols));
        }
        if (!isEachShown && maxFleetRows > 1) {
          const more = `and ${state.fleetNodes.length - maxFleetRows + 1} more, under Fleet in the menu`;
          openingRows.push({ id: 'agent:', offset: footerPreRows.length });
          footerPreRows.push(fitDisplayWidth(colorOn ? `  ${barFg}┃${rst}${panelBg}  ${fitDisplayWidth(`${fg(tokens.textFaint)}${more}${rst}`, innerW)}  ${rst}` : `  ┃  ${more}`, cols));
        }
      }
      if (colorOn) footerPreRows.push(fitDisplayWidth(`  ${barFg}╹${rst}${capFg}${'▀'.repeat(fillW)}${rst}`, cols));
    } else if (fleetBudget >= 1) {
      openingRows.push({ id: 'agent:', offset: footerPreRows.length });
      footerPreRows.push(
        fitDisplayWidth(
          `   ${fg(tokens.primary)}▸ Fleet (${state.fleetNodes.length})${rst} ${fg(tokens.textFaint)}make the window higher to see them${rst}`,
          cols,
        ),
      );
    }
  }

  let approvalStartRowOffset: number | null = null;
  let approvalActionRowOffset: number | null = null;
  const approvalActionRowOffsets: number[] = [];
  if (approvalBarRows.length > 0) {
    approvalStartRowOffset = footerPreRows.length;
    footerPreRows.push(...approvalBarRows);
    approvalActionRowOffset = footerPreRows.length - 1;
    for (let i = approvalActionRowCount; i >= 1; i -= 1) {
      approvalActionRowOffsets.push(footerPreRows.length - i);
    }
  }

  otherCardRows.forEach(({ id, chat, asks }, at) => {
    openingRows.push({ id: `card:${id}`, offset: footerPreRows.length });
    const left = at === otherCardRows.length - 1 ? otherCards.length - otherCardRows.length : 0;
    const end = `${left > 0 ? ` · and ${left} more` : ''}${at === 0 && !state.pendingApproval && state.composer.isEmpty() ? ` · ${ALT_KEY}+D answers it` : ''}`;
    const room = Math.max(12, cols - 7 - getDisplayWidth(end));
    const name = truncateDisplay(singleLine(chat), Math.max(8, Math.floor(room / 2)));
    const words = truncateDisplay(singleLine(asks), Math.max(4, room - getDisplayWidth(name) - 2));
    footerPreRows.push(fitDisplayWidth(
      `   ${fg(tokens.warning, { bold: true })}▲ ${name}:${rst} ${fg(tokens.text)}${words}${rst}${fg(tokens.textFaint)}${end}${rst}`, cols,
    ));
  });

  if (state.queued.length > 0) {
    const preview = state.queued
      .slice(0, 2)
      .map((q, i) => `#${i + 1} ${truncateDisplay(singleLine(shownMessage(q)), 36)}`)
      .join(' · ');
    openingRows.push({ id: 'waiting', offset: footerPreRows.length });
    const until = state.waitsWhilePaused ? 'Paused. Resume the chat in Fleet to send' : 'Waiting to be sent';
    footerPreRows.push(
      fitDisplayWidth(`   ${fg(tokens.accent)}▸ ${until} (${state.queued.length}):${rst} ${fg(tokens.textMuted)}${preview}${rst}`, cols),
    );
  }

  if (state.assistantNews) {
    const { name, color, text, needsUser, unread } = state.assistantNews;
    openingRows.push({ id: 'assistant', offset: footerPreRows.length });
    const end = unread > 1 ? ` · ${unread} unread` : '';
    const start = `${sanitizeDisplayText(name)}: `;
    const words = truncateDisplay(singleLine(sanitizeDisplayText(text)), Math.max(8, cols - 6 - getDisplayWidth(start) - end.length));
    footerPreRows.push(fitDisplayWidth(`   ${fg(color ? readableOn(tokens.backgroundPanel, color) : tokens.accent, { bold: true })}${start}${rst}${fg(needsUser ? tokens.warning : tokens.textMuted)}${words}${end}${rst}`, cols));
  }

  const widgets = state.pluginWidgets ?? [];
  widgets.slice(0, MAX_PLUGIN_TEXTS_BELOW).forEach(({ key, text }, index) => {
    const left = index === MAX_PLUGIN_TEXTS_BELOW - 1 ? widgets.length - MAX_PLUGIN_TEXTS_BELOW : 0;
    const more = left > 0 ? ` · ${left} more under Plugins` : '';
    const safeId = truncateDisplay(sanitizeDisplayText(key), 20);
    const safeContent = truncateDisplay(sanitizeDisplayText(text), Math.max(12, cols - 10 - safeId.length - more.length));
    footerPreRows.push(fitDisplayWidth(`   ${fg(tokens.info)}◈ ${safeId}:${rst} ${fg(tokens.textMuted)}${safeContent}${rst}${fg(tokens.textFaint)}${more}${rst}`, cols));
  });

  for (const trouble of state.troubles ?? []) {
    const { text, end } = typeof trouble === 'string' ? { text: trouble, end: '' } : trouble;
    const room = Math.max(12, cols - 6);
    const start = truncateDisplay(singleLine(sanitizeDisplayText(text)), end ? Math.max(Math.ceil(room / 2), room - getDisplayWidth(end)) : room);
    footerPreRows.push(fitDisplayWidth(`   ${fg(tokens.warning)}${truncateDisplay(`${start}${end}`, room)}${rst}`, cols));
  }

  const renderAutonomySlider = (lvl: AutonomyLevel | undefined): string => {
    if (!lvl) {
      return `${fg(tokens.textFaint)}Permissions:${rst} ${fg(tokens.text)}${sanitizeDisplayText(state.header.permissionMode)}${rst}`;
    }
    const idx = AUTONOMY_ORDER.indexOf(lvl);
    const stopColors = [tokens.info, tokens.primary, tokens.accent, tokens.warning, '#f5a97a', tokens.error];
    const bar = AUTONOMY_ORDER.map((_, i) => {
      if (i > idx) return `${fg(tokens.borderActive)}┄${rst}`;
      if (lvl === 'yolo') {
        const pulseHex = (i + spinnerTick) % 2 === 0 ? tokens.error : '#ff4fd8';
        return `${fg(pulseHex, { bold: true })}━${rst}`;
      }
      return `${fg(stopColors[i] ?? tokens.primary)}━${rst}`;
    }).join('');
    const labelText = lvl === 'yolo'
      ? 'YOLO!'
      : lvl === 'off'
        ? 'off (plan)'
        : state.header.fallbackLevel
          ? `${lvl}→${state.header.fallbackLevel}`
          : lvl;
    const labelStyled = lvl === 'yolo'
      ? `${fg(spinnerTick % 2 === 0 ? tokens.error : '#ff4fd8', { bold: true })}${labelText}${rst}`
      : state.header.isFallbackFault
        ? `${fg(tokens.warning)}${labelText}${rst}`
        : `${fg(tokens.text)}${labelText}${rst}`;
    return `${fg(tokens.textFaint)}Autonomy:${rst} ${bar} ${labelStyled}`;
  };

  const { menu: menuKey, autonomy: autonomyKey } = {
    menu: (state.header.keys?.menu ?? 'ctrl+k').toLowerCase(),
    autonomy: (state.header.keys?.autonomy ?? 'shift+tab').toLowerCase(),
  };
  const leftParts: string[] = [
    renderAutonomySlider(state.header.autonomyLevel),
    ...(state.header.isLimited || !autonomyKey ? [] : [renderKeycapPill(autonomyKey, tokens, colorOn)]),
  ];
  if (state.header.pendingApprovals > 0) {
    leftParts.push(`${fg(tokens.error, { bold: true })}! ${state.header.pendingApprovals} approval${state.header.pendingApprovals === 1 ? '' : 's'}${rst}`);
  }
  if (state.header.activeFleetCount > 0) {
    leftParts.push(`${fg(tokens.primary)}${state.header.activeFleetCount} agent${state.header.activeFleetCount === 1 ? '' : 's'}${rst}`);
  }
  // What is said below the chat for some seconds: in the last line where it has room beside the level and what waits for an
  // answer, or else in rows of its own.
  const saidWidth = widthBelowChat(cols);
  const said = state.header.statusMessage ? singleLine(state.header.statusMessage) : '';
  const saidRow = (line: string): string => fitDisplayWidth(`   ${fg(tokens.warning)}${line}${rst}`, cols);
  const isSaidLong = getDisplayWidth(stripAnsi(leftParts.join('  '))) + 2 + getDisplayWidth(said) > saidWidth;
  const saidRows: string[] = [];
  if (isSaidLong && !state.modal) {
    // A row of the message box and three of the chat stay in sight.
    const room = height - headerRows.length - footerPreRows.length - searchBarHeight - composerChromeRows - 5;
    if (room > 1) saidRows.push(...firstLines(said, saidWidth, room));
    footerPreRows.push(...saidRows.map(saidRow));
  } else if (isSaidLong && state.modal?.surfaceLayer) {
    // Behind a window only the rows under it can be read.
    const { y, lines } = state.modal.surfaceLayer;
    const room = height - y - lines.length;
    if (room > 1) saidRows.push(...firstLines(said, saidWidth, room));
  }

  // An open window, the search and the hidden field for a secret take every key, so none stops anything until they are closed.
  const isStopFree = !state.modal && !state.search?.active && !state.secretPrompt?.inField;
  const pushRunningRow = (glyph: string, phrase: string, elapsed: string, keyShown: RunningKey | undefined): void => {
    const keyHint = keyShown && isStopFree
      ? `${renderKeycapPill(keyShown.key, tokens, colorOn)} ${fg(tokens.textFaint)}${keyShown.does}${rst}`
      : '';
    const left = `   ${paintGradientText(glyph, tokens.brand, tokens.brandEnd, { bold: true, noColor })}  ${fg(tokens.textMuted)}${sanitizeDisplayText(phrase)}${rst}${fg(tokens.textFaint)}${elapsed}${rst}`;
    // A long text gives way to the key.
    const leftWidth = cols - getDisplayWidth(stripAnsi(keyHint)) - 5;
    footerPreRows.push(
      keyHint && leftWidth >= 20
        ? fitDisplayWidth(`${fitDisplayWidth(left, leftWidth)}  ${keyHint}   `, cols)
        : fitDisplayWidth(left, cols),
    );
  };

  if (state.waiting) pushRunningRow('▸', state.waiting.text, '', state.waiting.key);

  // Live Throbber Row directly above composer when a turn is active, or work goes on after it
  if ((state.header.turnRunning || state.header.throbberText) && !state.pendingApproval) {
    // The spinner only moves while a reply runs.
    const glyph = state.header.turnRunning ? SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length]! : '▸';
    const elapsed = typeof state.header.throbberElapsedMs === 'number' && state.header.throbberElapsedMs >= 100
      ? ` · ${formatElapsed(state.header.throbberElapsedMs)}`
      : '';
    pushRunningRow(glyph, state.header.throbberText ?? 'Thinking…', elapsed, state.header.throbberKey);
  }

  // The secret the agent asks for, right over the message box, with the way to its hidden field
  let secretRow: {
    readonly offset: number;
    readonly controls: ReadonlyArray<{ readonly id: string; readonly x: number; readonly width: number }>;
    readonly cursorCol: number;
  } | undefined;
  if (state.secretPrompt) {
    const { title, text, inField, cursor } = state.secretPrompt;
    const drawn = state.secretPrompt.controls.map((c) => {
      const row = `${c.key ? `${renderKeycapPill(c.key, tokens, colorOn)} ` : ''}${fg(tokens.textMuted)}${c.label}${rst}`;
      return { id: c.id, row, width: getDisplayWidth(stripAnsi(row)) };
    });
    const drawnWidth = (): number => drawn.reduce((sum, c) => sum + c.width + 2, -2);
    while (drawn.length > 1 && drawnWidth() > cols - 30) drawn.pop();
    const room = Math.max(8, cols - Math.max(0, drawnWidth()) - 9);
    const head = truncateDisplay(`▸ ${singleLine(title)}:`, Math.max(6, room - (inField ? 12 : 0)));
    const restRoom = Math.max(0, room - getDisplayWidth(head) - 1);
    // Of a long secret as many dots as there is room for, on both sides of the cursor.
    const behind = cursor === undefined ? 0 : Math.min(text.length - cursor, Math.floor(restRoom / 3));
    const rest = cursor === undefined ? truncateDisplay(singleLine(text), restRoom) : text.slice(0, Math.min(cursor, restRoom - behind) + behind);
    const leftWidth = 4 + getDisplayWidth(head) + getDisplayWidth(rest);
    let x = Math.max(leftWidth + 2, cols - drawnWidth() - 3);
    footerPreRows.push(fitDisplayWidth(
      `   ${fg(tokens.warning, { bold: true })}${head}${rst} ${fg(tokens.text)}${rest}${rst}${' '.repeat(x - leftWidth)}${drawn.map((c) => c.row).join('  ')}`,
      cols,
    ));
    const controls = drawn.map((c) => {
      const at = x;
      x += c.width + 2;
      return { id: c.id, x: at, width: c.width };
    });
    secretRow = { offset: footerPreRows.length - 1, controls, cursorCol: leftWidth + 1 - behind };
  }

  // 3. Borderless Tinted Surface Composer (matches main-tui-cockpit.png & main:composer.ts)
  const composerFillWidth = Math.max(1, cols - 5);
  const composerInnerWidth = Math.max(1, composerFillWidth - 4);
  const wrappedComposer = state.composer.renderWrappedLines(composerInnerWidth);
  const maxComposerLines = Math.min(4, Math.max(1, height - headerRows.length - footerPreRows.length - searchBarHeight - composerChromeRows - 2));
  let visibleStart = 0;
  if (wrappedComposer.cursorRow >= maxComposerLines) {
    visibleStart = wrappedComposer.cursorRow - maxComposerLines + 1;
  }
  const asked = state.pendingApproval?.questions?.[state.questionIndex ?? 0];
  const visibleComposerLines = wrappedComposer.lines
    .slice(visibleStart, visibleStart + maxComposerLines)
    // A secret answer is typed hidden.
    .map((line) => (asked?.secret ? '•'.repeat(stripAllAnsi(line).length) : line));
  const modeBarHex = autonomyBarColor(state.header.autonomyLevel, tokens, spinnerTick);
  const barFg = fg(modeBarHex);
  const fillBg = bg(tokens.backgroundElement);
  const capFillFg = fg(tokens.backgroundElement);
  const { turnRunning, throbberKey } = state.header;
  const placeholderText = turnRunning
    // In the chat of an agent Esc goes back
    ? `Write while it works${throbberKey && isStopFree ? `, or press ${throbberKey.key === 'esc' ? 'Esc' : 'Ctrl+C'} to stop` : ''}`
    : state.nextMessage
      ? `Tab: ${state.nextMessage}`
      : assistant ? `Write to ${safeTitle}`
      : composerInnerWidth >= 53 ? 'Ask anything, or type / for commands and @ for files' : 'Ask anything, / for commands, @ for files';

  const composerBoxRows: string[] = [];
  if (colorOn) {
    composerBoxRows.push(fitDisplayWidth(`  ${barFg}╻${rst}${capFillFg}${'▄'.repeat(composerFillWidth)}${rst}`, cols));
    if (useComposerPadRows) {
      composerBoxRows.push(fitDisplayWidth(`  ${barFg}┃${rst}${fillBg}${' '.repeat(composerFillWidth)}${rst}`, cols));
    }
    visibleComposerLines.forEach((line, idx) => {
      const isPlaceholder = line.length === 0 && idx === 0 && state.composer.isEmpty();
      const rawText = isPlaceholder ? placeholderText : stripAllAnsi(line);
      const textFg = isPlaceholder ? fg(tokens.textFaint) : fg(tokens.text);
      const fitted = fitDisplayWidth(rawText, composerInnerWidth);
      composerBoxRows.push(fitDisplayWidth(`  ${barFg}┃${rst}${fillBg}${textFg}  ${fitted}  ${rst}`, cols));
    });
    if (useComposerPadRows) {
      composerBoxRows.push(fitDisplayWidth(`  ${barFg}┃${rst}${fillBg}${' '.repeat(composerFillWidth)}${rst}`, cols));
    }
    composerBoxRows.push(fitDisplayWidth(`  ${barFg}╹${rst}${capFillFg}${'▀'.repeat(composerFillWidth)}${rst}`, cols));
  } else {
    composerBoxRows.push(fitDisplayWidth(`  ╻${'─'.repeat(composerFillWidth)}`, cols));
    visibleComposerLines.forEach((line, idx) => {
      const isPlaceholder = line.length === 0 && idx === 0 && state.composer.isEmpty();
      const rawText = isPlaceholder ? placeholderText : stripAllAnsi(line);
      composerBoxRows.push(fitDisplayWidth(`  ┃  ${fitDisplayWidth(rawText, composerInnerWidth)}`, cols));
    });
    composerBoxRows.push(fitDisplayWidth(`  ╹${'─'.repeat(composerFillWidth)}`, cols));
  }

  // 4. Crisp 1-Row Bottom Status Bar with Progressive Autonomy Slider + Keycap Pills (matches main-tui-cockpit.png)
  if (state.modal && saidRows.length > 0) {
    const last = saidRows.pop()!;
    composerBoxRows.push(...saidRows.map(saidRow));
    leftParts.splice(0, leftParts.length, `${fg(tokens.warning)}${last}${rst}`);
  } else if (said && saidRows.length === 0) {
    // It stands there for some seconds only. In a window too low for a row of its own it is shown instead of the others.
    if (getDisplayWidth(stripAnsi(leftParts.join('  '))) + 2 + getDisplayWidth(said) > saidWidth) leftParts.length = 0;
    leftParts.push(`${fg(tokens.warning)}${truncateDisplay(said, saidWidth)}${rst}`);
  }
  const pluginLines = state.header.pluginLines ?? [];
  for (const { text } of pluginLines.slice(0, MAX_PLUGIN_TEXTS_BELOW)) {
    leftParts.push(`${fg(tokens.accent)}${truncateDisplay(sanitizeDisplayText(text), 24)}${rst}`);
  }
  if (pluginLines.length > MAX_PLUGIN_TEXTS_BELOW) {
    leftParts.push(`${fg(tokens.textFaint)}${pluginLines.length - MAX_PLUGIN_TEXTS_BELOW} more under Plugins${rst}`);
  }

  const safeBranch = state.header.gitBranch ? sanitizeDisplayText(state.header.gitBranch) : '';
  const safeModelLabel = sanitizeDisplayText(state.header.model || nameOfProgram(state.header.driverId));
  const rightCandidates: Array<{ readonly priority: number; readonly rendered: string }> = [];
  if (safeBranch) {
    const dirtySuffix = state.header.gitDirty ? `${fg(tokens.warning)}, changed${rst}` : '';
    rightCandidates.push({ priority: state.header.isBranchOfFolder ? 0 : 2, rendered: `${fg(tokens.textFaint)}branch ${safeBranch}${rst}${dirtySuffix}` });
  }
  if (typeof state.header.contextPercent === 'number' && Number.isFinite(state.header.contextPercent)) {
    const pct = Math.max(0, Math.min(100, Math.round(state.header.contextPercent)));
    const ctxColor = pct >= 80 ? tokens.error : pct >= 65 ? tokens.warning : tokens.textFaint;
    rightCandidates.push({ priority: 3, rendered: `${fg(ctxColor)}context ${pct}%${rst}` });
  }
  if (state.header.conversationTotal) {
    rightCandidates.push({ priority: 1, rendered: `${fg(tokens.textFaint)}${state.header.conversationTotal}${rst}` });
  }
  rightCandidates.push({ priority: 4, rendered: `${fg(tokens.textFaint)}model ${truncateDisplay(safeModelLabel, 28)}${rst}` });
  rightCandidates.push({ priority: 5, rendered: `${menuKey ? `${renderKeycapPill(menuKey, tokens, colorOn)} ` : ''}${fg(tokens.textFaint)}menu${rst}` });

  const leftStr = `   ${leftParts.join('  ')}`;
  const leftWidth = getDisplayWidth(stripAnsi(leftStr));
  const selectedRight: string[] = [];
  // Include right segments in order while they fit cleanly with >= 3 cols gap
  let rightBudget = cols - leftWidth - 6;
  const kept = [...rightCandidates];
  while (kept.length > 0) {
    const joined = kept.map((k) => k.rendered).join('  ');
    if (getDisplayWidth(stripAnsi(joined)) <= rightBudget) {
      selectedRight.push(...kept.map((k) => k.rendered));
      break;
    }
    // Drop lowest priority segment first
    let dropIdx = 0;
    for (let i = 1; i < kept.length; i += 1) {
      if (kept[i]!.priority < kept[dropIdx]!.priority) dropIdx = i;
    }
    kept.splice(dropIdx, 1);
  }
  const rightStatusStr = selectedRight.join('  ');
  const rightStatusWidth = getDisplayWidth(stripAnsi(rightStatusStr));
  const statusGap = cols - leftWidth - rightStatusWidth - 3;
  const hintRow = rightStatusStr && statusGap >= 2
    ? fitDisplayWidth(`${leftStr}${' '.repeat(statusGap)}${rightStatusStr}   `, cols)
    : fitDisplayWidth(leftStr, cols);

  const footerTotalHeight = footerPreRows.length + searchBarHeight + composerBoxRows.length + 1;

  // 5. Build Scrollable Viewport (centered vaporwave splash when empty; BOTTOM-ALIGNED transcript when active!)
  const viewportHeight = Math.max(1, height - headerRows.length - footerTotalHeight);
  const viewportRows: string[] = [];
  const viewportCellLines: Line[] = [];
  transcript.update(state.transcriptLines, cols, state.transcriptBlocks);
  let clampedScroll = 0;
  let maxScroll = 0;
  let scrollTop = 0;
  let searchMatchCount = 0;
  let searchGoesOn = false;
  let searchRow: number | undefined;
  let searchStatusRow = '';
  const hasTranscript = state.transcriptLines.length > 0;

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
    const searchQuery = state.search?.active ? state.search.query.trim() : '';
    const isClosedMatch = (line: Line): boolean => state.search?.closedRows?.has(line) ?? false;
    const qLower = searchQuery.toLowerCase();
    let found: FoundRow | undefined;
    if (searchQuery) {
      const { count, at, goesOn } = transcript.search(qLower, isClosedMatch, state.search?.matchIndex ?? 0);
      searchMatchCount = count;
      searchGoesOn = goesOn;
      found = at;
    } else {
      transcript.forgetSearch();
    }

    const scrolledSliceHeight = viewportHeight > 1 ? viewportHeight - 1 : viewportHeight;
    clampedScroll = transcript.follow(scrollOffsetRaw, scrolledSliceHeight);
    if (found) {
      // Drawing what is around the row can move it.
      for (let before = -1; before !== transcript.length;) {
        searchRow = transcript.rowOf(found, qLower, isClosedMatch, state.onRowsMoved);
        before = transcript.length;
        clampedScroll = transcript.settle(
          transcript.length - 1 - searchRow - Math.floor(scrolledSliceHeight / 2), scrolledSliceHeight, false, state.onRowsMoved,
        );
      }
    } else {
      const staysThere = scrollOffsetRaw > 0 && transcript.keepsTop(scrollOffsetRaw);
      clampedScroll = transcript.settle(clampedScroll, scrolledSliceHeight, keepsTop || staysThere, state.onRowsMoved);
    }
    const activeMatchLine = searchRow;
    maxScroll = transcript.length > viewportHeight ? transcript.length - scrolledSliceHeight : 0;
    clampedScroll = Math.max(0, Math.min(maxScroll, clampedScroll));

    const hasScrollPill = clampedScroll > 0 && viewportHeight > 1;
    const transcriptSliceHeight = hasScrollPill ? viewportHeight - 1 : viewportHeight;
    const endIndex = transcript.length - clampedScroll;
    const startIndex = Math.max(0, endIndex - transcriptSliceHeight);
    scrollTop = startIndex;
    if (clampedScroll > 0) transcript.noteTop(startIndex, clampedScroll, state.transcriptBlocks);
    else transcript.forgetTop();
    const slice = transcript.slice(startIndex, endIndex);

    // BOTTOM-ALIGN transcript content (pad blank rows at TOP, matching main:conversation-layout.ts!)
    const topBlankRows = Math.max(0, transcriptSliceHeight - slice.length);
    for (let i = 0; i < topBlankRows; i += 1) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }

    for (let i = 0; i < slice.length; i += 1) {
      const absIdx = startIndex + i;
      const item = slice[i]!;
      if (searchQuery) {
        // A closed row with the match inside shows it on its fold mark.
        const isInside = state.search?.closedRows?.has(item.line) && !item.plainLower.includes(searchQuery.toLowerCase());
        const shownMatch = isInside ? /[▸>…]/.exec(stripAnsi(item.text))?.[0] ?? '' : searchQuery;
        const rendered = fitDisplayWidth(highlightSearchRow(item.text, shownMatch, absIdx === activeMatchLine, noColor), cols);
        viewportRows.push(rendered);
        viewportCellLines.push(noColor
          ? stringToLine(rendered, { width: cols })
          : highlightSearchCells(item.line, shownMatch, absIdx === activeMatchLine, tokens));
      } else {
        viewportRows.push(item.fittedText);
        viewportCellLines.push(item.line);
      }
    }

    if (hasScrollPill) {
      const pillPlain = ` ↓ Back to bottom (${clampedScroll} line${clampedScroll === 1 ? '' : 's'} below · End) `;
      const pill = noColor
        ? pillPlain
        : `${bg(tokens.backgroundSelected)}${fg(readableOn(tokens.backgroundSelected, tokens.primary), { bold: true })}${pillPlain}${rst}`;
      const padLeft = Math.max(0, cols - getDisplayWidth(pillPlain) - 3);
      const pillRow = fitDisplayWidth(`${' '.repeat(padLeft)}${pill}`, cols);
      viewportRows.push(pillRow);
      viewportCellLines.push(stringToLine(pillRow, { width: cols, chrome: true }));
    }
  }

  if (state.search?.active) {
    const matchInfo = !state.search.query.trim() ? 'type to search'
      : searchGoesOn && searchRow === undefined ? 'searching…'
        : searchMatchCount > 0
          ? `${((state.search.matchIndex % searchMatchCount) + searchMatchCount) % searchMatchCount + 1}/${searchMatchCount}${searchGoesOn ? '…' : ''}`
          : '0/0';
    searchStatusRow = fitDisplayWidth(
      `   ${fg(tokens.primary, { bold: true })}Search:${rst} ${fg(tokens.text)}${sanitizeInputPreview(state.search.query)}${rst}  ${fg(tokens.textFaint)}[${matchInfo} · Enter next · Esc close]${rst}`,
      cols,
    );
  }

  // Assemble full screen rows — NEVER truncate the bottom `hintRow` status bar (row `height - 1`)
  const fixedBottomRows: string[] = [
    ...footerPreRows,
    ...(state.search?.active ? [searchStatusRow] : []),
    ...composerBoxRows,
    hintRow,
  ];
  const maxBodyRows = Math.max(0, height - headerRows.length - fixedBottomRows.length);
  const fittedViewportRows = viewportRows.slice(0, maxBodyRows);
  const fittedViewportCellLines = viewportCellLines.slice(0, maxBodyRows);
  const rows: string[] = [
    ...headerRows,
    ...fittedViewportRows,
    ...fixedBottomRows,
  ];
  let trimmedBottomCount = 0;
  let trimmedTopCount = 0;
  if (rows.length > height) {
    // Preserve header and guaranteed final status bar (`hintRow`) even on extremely tight heights
    const overflow = rows.length - height;
    const trimStart = headerRows.length + fittedViewportRows.length;
    const removable = Math.min(overflow, Math.max(0, fixedBottomRows.length - 1));
    rows.splice(trimStart, removable);
    trimmedBottomCount = removable;
    if (rows.length > height) {
      trimmedTopCount = rows.length - height;
      rows.splice(0, trimmedTopCount);
    }
  }
  while (rows.length < height) rows.splice(Math.max(0, rows.length - 1), 0, ' '.repeat(cols));

  // Compute hardware cursor inside borderless surface composer (1-based)
  const composerFirstContentRow =
    headerRows.length
    + fittedViewportRows.length
    + footerPreRows.length
    + searchBarHeight
    - trimmedBottomCount
    - trimmedTopCount
    + 1 // top cap row
    + (colorOn && useComposerPadRows ? 1 : 0)
    + 1; // 1-based row index
  const cursorVisibleRow = Math.max(0, Math.min(visibleComposerLines.length - 1, wrappedComposer.cursorRow - visibleStart));
  let cursor: CursorPosition = {
    row: Math.max(1, Math.min(height, composerFirstContentRow + cursorVisibleRow)),
    col: Math.max(1, Math.min(cols, Math.min(Math.max(1, cols - 3), 6 + wrappedComposer.cursorCol))), // "  ┃  " = 5 cols -> 1-based col 6
    visible: !state.modal && !state.search?.active,
  };
  /** Where a row of `footerPreRows` stands on the screen; below 0 when there was no room for it. */
  const screenRowOf = (offset: number): number =>
    (offset >= trimmedBottomCount ? headerRows.length + fittedViewportRows.length + offset - trimmedBottomCount - trimmedTopCount : -1);
  const secretRowY = secretRow ? screenRowOf(secretRow.offset) : -1;
  if (secretRow && secretRowY >= 0 && state.secretPrompt?.inField) {
    cursor = { ...cursor, row: secretRowY + 1, col: Math.min(cols, secretRow.cursorCol) };
  }

  // Populate 2D typed Cell-grid using COW shared rows (zero per-frame 3,000-cell clone!)
  const transcriptStartRow = headerRows.length;
  const hasBottomPill = hasTranscript && clampedScroll > 0 && fittedViewportRows.length > 1;
  const transcriptHeight = hasBottomPill ? fittedViewportRows.length - 1 : fittedViewportRows.length;
  const gridRows: Line[] = new Array<Line>(height);
  for (let y = 0; y < height; y += 1) {
    if (y >= transcriptStartRow && y < transcriptStartRow + fittedViewportRows.length) {
      const vpLine = fittedViewportCellLines[y - transcriptStartRow];
      gridRows[y] = vpLine ?? stringToLine(rows[y] ?? '', { width: cols });
    } else {
      const rowText = rows[y] ?? '';
      gridRows[y] = transcript.cache.getChromeLine(rowText, cols);
    }
  }
  const grid = new TerminalBuffer(cols, height, gridRows);

  // Apply pre-modal transforms (e.g. text selection highlight) BEFORE modals dim/cover the grid
  state.preModalTransformGrid?.(grid, {
    transcriptStartRow,
    transcriptHeight,
    scrollTop,
    historyLength: transcript.length,
  });

  // 6. Overlay Composer Popup (slash / @file) & Borderless Dimmed Surface-Kit Modals
  const layersToCompose: SurfaceLayer[] = [...(state.extraLayers ?? [])];
  const modalHitTargets: ModalScreenHitTarget[] = [];

  const registerLayerHits = (layer: SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined }): void => {
    for (const h of layer.hitTargets ?? []) {
      modalHitTargets.push({
        id: h.id,
        x: layer.x + h.x,
        y: layer.y + h.y,
        width: h.width,
        height: h.height,
        what: h.what,
        isSelected: h.isSelected,
      });
    }
  };

  // Determine whether the ENTIRE approval bar (header + detail + action row) is genuinely visible and unobstructed.
  let visibleApprovalId: string | undefined;
  let approvalStartY = -1;
  let approvalRowY = -1;
  if (
    approvalStartRowOffset !== null
    && approvalActionRowOffset !== null
    && approvalStartRowOffset >= trimmedBottomCount
    && state.pendingApproval
    && !state.modal
    && !state.search?.active
  ) {
    approvalStartY =
      headerRows.length
      + fittedViewportRows.length
      + approvalStartRowOffset
      - trimmedBottomCount
      - trimmedTopCount;
    approvalRowY =
      headerRows.length
      + fittedViewportRows.length
      + approvalActionRowOffset
      - trimmedBottomCount
      - trimmedTopCount;
    if (approvalHorizontallyComplete && approvalStartY >= 0 && approvalRowY >= approvalStartY && approvalRowY < height - 1) {
      visibleApprovalId = state.pendingApproval.id;
    }
  }

  let popupLayer: (SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined }) | null = null;
  if (state.slashCompletions && !state.modal) {
    const { items, selectedIndex, count, note } = state.slashCompletions;
    const clampedSel = Math.max(0, Math.min(items.length - 1, selectedIndex));
    const isAtFile = items[0]?.command.startsWith('@') ?? true;
    const room = cols - 10;
    const popupRows: KitRow[] = items.map((item, idx) => ({
      // The end of a long path says which file it is.
      label: !item.command.startsWith('@') ? `/${item.command}`
        : getDisplayWidth(item.command) > room ? `@…${tailText(item.command, room - 2)}` : item.command,
      of: item.command,
      desc: item.summary,
      selected: idx === clampedSel,
      hitId: `popup:${idx}`,
    }));
    const anchorY = headerRows.length + fittedViewportRows.length;
    popupLayer = buildComposerPopupLayer({
      rows: popupRows.length > 0 || !note ? popupRows : [{ label: note, muted: true }],
      count: count ?? String(items.length),
      screenWidth: cols,
      anchorY,
      maxRows: 8,
      title: isAtFile ? 'workspace files' : 'commands',
      hint: items.length > 0 && note ? note : isAtFile ? '↑↓ move · ⏎ insert' : '↑↓ move · tab complete · ⏎ run',
      tokens,
      isLight: state.isLightTheme,
    });
    if (popupLayer) {
      layersToCompose.push(popupLayer);
      registerLayerHits(popupLayer);
      // Mirror popup plain text onto `rows` for string-based assertions
      popupLayer.lines.forEach((line, idx) => {
        const targetY = popupLayer!.y + idx;
        if (targetY >= 0 && targetY < rows.length) {
          const plain = line.map((c) => c.char).join('');
          rows[targetY] = fitDisplayWidth(`${' '.repeat(popupLayer!.x)}${plain}`, cols);
        }
      });
      // If the floating popup overlaps any row of the approval bar, treat the approval bar as obscured.
      if (visibleApprovalId && popupLayer.y + popupLayer.lines.length - 1 >= approvalStartY && popupLayer.y <= approvalRowY) {
        visibleApprovalId = undefined;
      }
    }
  }

  // Register clickable approval buttons ONLY when the full approval bar is visible and unobstructed.
  if (visibleApprovalId && approvalActionRowOffsets.length > 0 && state.pendingApproval) {
    for (const rowOffset of approvalActionRowOffsets) {
      const targetRowY =
        headerRows.length
        + fittedViewportRows.length
        + rowOffset
        - trimmedBottomCount
        - trimmedTopCount;
      const plainApprovalRow = stripAnsi(footerPreRows[rowOffset] ?? '');
      for (const [key, label] of [['y', 'once'], ['o', 'once (online)'], ['a', 'this chat'], ['a', 'that chat'], ['w', 'this project'], ['w', 'that project'], ['A', 'always'], ['N', 'deny with a reason'], ['n', 'deny'], [`${ALT_KEY}+D`, 'details'], ['d', 'details']] as const) {
        const needle = `${key}  ${label}`;
        const altNeedle = `[${key}] ${label}`;
        const matchNeedle = plainApprovalRow.indexOf(needle) >= 0 ? needle : altNeedle;
        const charPos = plainApprovalRow.indexOf(matchNeedle);
        if (charPos >= 0) {
          const displayX = getDisplayWidth(plainApprovalRow.slice(0, charPos));
          const isStyledPill = matchNeedle === needle;
          const x = isStyledPill ? Math.max(0, displayX - 1) : displayX;
          const span = isStyledPill ? getDisplayWidth(needle) + 1 : getDisplayWidth(altNeedle);
          modalHitTargets.push({
            id: `approval:${label === 'details' ? 'd' : key}:${state.pendingApproval.id}`,
            x,
            y: targetRowY,
            width: span,
            height: 1,
          });
        }
      }
    }
  }

  if (secretRow && secretRowY >= 0 && !state.modal && !state.search?.active) {
    for (const c of secretRow.controls) modalHitTargets.push({ id: `secret:${c.id}`, x: c.x, y: secretRowY, width: c.width, height: 1 });
  }
  if (!state.modal && !state.search?.active) {
    if (assistant && shownTitle) modalHitTargets.push({ id: 'assistant-list', x: leftBaseWidth + 2, y: 0, width: getDisplayWidth(`${shownTitle}${does}`), height: 1 });
    for (const { id, offset } of openingRows) {
      const y = screenRowOf(offset);
      if (y >= 0) modalHitTargets.push({ id, x: 0, y, width: cols, height: 1 });
    }
  }

  if (!state.modal) {
    // After the list above the message box, which lies over them.
    fittedViewportCellLines.slice(0, transcriptHeight).forEach((line, at) => {
      const offered = line[0]?.offers;
      if (!offered?.way) return;
      const { from, to } = textColumns(line);
      modalHitTargets.push({
        id: `way:${offered.replyId}:${offered.way}`, x: from, y: transcriptStartRow + at, width: to - from, height: 1, comesByItself: true,
      });
    });
  }

  if (state.modal) {
    const modal = state.modal;
    if (modal.kind === 'surface' && modal.surfaceLayer) {
      layersToCompose.push(modal.surfaceLayer);
      registerLayerHits(modal.surfaceLayer as SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined });
      cursor = { row: 1, col: 1, visible: false };
    } else if (modal.kind === 'picker') {
      const filtered = filterPickerItems(modal.items, modal.query);
      const layer = buildCommandPaletteModal({
        title: modal.title,
        placeholder: modal.placeholder,
        query: modal.query,
        items: filtered,
        totalItemCount: modal.items.length,
        selectedIndex: modal.selectedIndex,
        cols,
        rows: height,
        isLight: state.isLightTheme,
        tokens,
      });
      layersToCompose.push(layer);
      registerLayerHits(layer as SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined });
      layer.lines.forEach((line, idx) => {
        const targetY = layer.y + idx;
        if (targetY >= 0 && targetY < rows.length) {
          rows[targetY] = fitDisplayWidth(`${' '.repeat(layer.x)}${line.map((c) => c.char).join('')}`, cols);
        }
      });
      cursor = { row: 1, col: 1, visible: false };
    } else if (modal.kind === 'shortcuts') {
      const layer = buildShortcutsHelpModal({
        cols,
        rows: height,
        scrollOffset: modal.selectedIndex,
        keybindings: state.keybindings,
        isLight: state.isLightTheme,
        tokens,
      });
      layersToCompose.push(layer);
      registerLayerHits(layer as SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined });
      layer.lines.forEach((line, idx) => {
        const targetY = layer.y + idx;
        if (targetY >= 0 && targetY < rows.length) {
          rows[targetY] = fitDisplayWidth(`${' '.repeat(layer.x)}${line.map((c) => c.char).join('')}`, cols);
        }
      });
      cursor = { row: 1, col: 1, visible: false };
    } else {
      const allBodyLines = modal.bodyLines ?? [];
      const layer = buildSurfaceModalLayer({
        title: modal.title,
        cols,
        rows: height,
        bodyLines: allBodyLines,
        scrollOffset: modal.selectedIndex,
        isLight: state.isLightTheme,
        tokens,
      });
      layersToCompose.push(layer);
      registerLayerHits(layer as SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined });
      layer.lines.forEach((line, idx) => {
        const targetY = layer.y + idx;
        if (targetY >= 0 && targetY < rows.length) {
          rows[targetY] = fitDisplayWidth(`${' '.repeat(layer.x)}${line.map((c) => c.char).join('')}`, cols);
        }
      });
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

  // Compute clickable status-bar regions on row `height - 1` using display columns
  const statusRowIdx = height - 1;
  const plainStatus = stripAnsi(hintRow);
  const footerTargets: FooterHitTarget[] = browserAt === undefined ? []
    : [{ id: 'browser', row: 0, startCol: browserAt, endCol: browserAt + browserWidth - 1 }];
  const addFooterRange = (id: FooterHitTarget['id'], startNeedle: string, endNeedle?: string): void => {
    const startCharIdx = plainStatus.indexOf(startNeedle);
    if (startCharIdx < 0) return;
    const startCol = getDisplayWidth(plainStatus.slice(0, startCharIdx));
    let endCharEnd = startCharIdx + startNeedle.length;
    if (endNeedle) {
      const endPos = plainStatus.indexOf(endNeedle, startCharIdx);
      if (endPos >= startCharIdx) endCharEnd = endPos + endNeedle.length;
    }
    const endCol = Math.max(startCol, getDisplayWidth(plainStatus.slice(0, endCharEnd)) - 1);
    footerTargets.push({ id, row: statusRowIdx, startCol, endCol });
  };
  if (!state.header.isLimited) addFooterRange('autonomy', 'Autonomy:', autonomyKey);
  if (safeBranch) {
    const fullBranch = `branch ${safeBranch}${state.header.gitDirty ? ', changed' : ''}`;
    addFooterRange('changes', fullBranch);
  }
  if (typeof state.header.contextPercent === 'number' && Number.isFinite(state.header.contextPercent)) {
    const pct = Math.max(0, Math.min(100, Math.round(state.header.contextPercent)));
    addFooterRange('context', `context ${pct}%`);
  }
  if (state.header.conversationTotal) addFooterRange('usage', state.header.conversationTotal);
  addFooterRange('model', `model ${truncateDisplay(safeModelLabel, 28)}`);
  if (menuKey) addFooterRange('palette', menuKey, 'menu');
  else addFooterRange('palette', 'menu');
  if (state.header.activeFleetCount > 0) {
    addFooterRange('fleet', `${state.header.activeFleetCount} agent${state.header.activeFleetCount === 1 ? '' : 's'}`);
  }

  return {
    rows,
    grid,
    historyLines: transcript,
    transcriptStartRow,
    transcriptHeight,
    scrollTop,
    cols,
    height,
    cursor,
    scrollOffset: clampedScroll,
    maxScrollOffset: maxScroll,
    searchMatchCount,
    ...(searchGoesOn ? { searchGoesOn } : {}),
    ...(searchRow !== undefined ? { searchRow } : {}),
    isSaidInRows: saidRows.length > 0,
    footerTargets,
    modalHitTargets,
    ...(visibleApprovalId !== undefined ? { visibleApprovalId } : {}),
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
  private readonly diffEngine: DiffEngine;
  private readonly lifecycle: TerminalLifecycleController;
  private readonly transcript = new TranscriptRows();
  private active = false;
  private scrollOffset = 0;
  private keepsTop = false;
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
    this.diffEngine.reset();
    this.lifecycle.enter();
  }

  leave(): void {
    if (!this.active) return;
    this.active = false;
    this.frontBuffer = null;
    this.diffEngine.reset();
    this.lifecycle.restore();
  }

  /** To be called before all rows between two are read: numbers of rows that were only estimated are put right. */
  settleBetween(from: number, to: number, moved: (from: number, by: number) => void): void {
    const frame = this.lastFrame;
    const height = frame?.transcriptHeight ?? 0;
    let shownEnd = frame ? frame.scrollTop + height : 0;
    this.transcript.settleBetween(from, to, (row, by) => {
      // The screen stays where it is, and so does what it was scrolled to since: how far that is from the end changes with the rows below it.
      if (row < shownEnd) shownEnd += by;
      else this.transcript.moveEnd(by);
      const end = this.transcript.length - by - this.scrollOffset;
      if (this.scrollOffset > 0 && (this.keepsTop ? row > end - height : row >= end)) this.scrollOffset = Math.max(0, this.scrollOffset + by);
      moved(row, by);
    });
  }

  /** The rows of the transcript on the screen with `around` more above and below, where it was scrolled to since the last frame. */
  private rowsAround(around: number): { readonly from: number; readonly to: number } {
    const end = this.transcript.length - this.scrollOffset;
    return { from: end - (this.lastFrame?.transcriptHeight ?? 0) - around, to: end - 1 + around };
  }

  /** The same as `settleBetween`, for what stands around the screen. */
  settleAround(around: number, moved: (from: number, by: number) => void): void {
    const { from, to } = this.rowsAround(around);
    this.settleBetween(from, to, moved);
  }

  /** Which of the lines and groups of the last frame these are, from one up to another. */
  itemsAround(around: number): { readonly from: number; readonly to: number } {
    const { from, to } = this.rowsAround(around);
    return this.transcript.itemsBetween(from, to);
  }

  /** What stands at the top of the screen. Undefined while it shows the end. */
  topPlace(): Place | undefined {
    return this.scrollOffset > 0 ? this.transcript.topPlace() : undefined;
  }

  /** Go to a place from an earlier `topPlace`, which was `offset` rows above the end then. */
  goTo(place: Place, offset: number): void {
    this.setScrollOffset(offset);
    this.transcript.goTo(place, this.scrollOffset);
  }

  /** The number that a row of the transcript has now, or -1. */
  rowOf(row: Line | GroupLink): number {
    return Array.isArray(row) ? this.transcript.indexOf(row) : this.transcript.indexOfLink(row);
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
    const offset = Math.max(0, Math.min(total - scrolledSliceHeight, total - 1 - row - Math.floor(scrolledSliceHeight / 2)));
    this.scrollOffset = offset;
    this.keepsTop = false;
  }

  invalidate(): void {
    this.frontBuffer = null;
    this.diffEngine.reset();
    this.clearTranscript();
  }

  private clearTranscript(): void {
    this.transcript.cache.clear();
    this.transcript.clear();
  }

  getWrapCacheStats(): WrapCacheStats {
    return this.transcript.cache.getStats();
  }

  getScrollOffset(): number {
    return this.scrollOffset;
  }

  scrollBy(deltaLines: number): void {
    const max = this.lastFrame?.maxScrollOffset ?? 0;
    this.scrollOffset = Math.max(0, Math.min(max, this.scrollOffset + deltaLines));
    this.keepsTop = deltaLines < 0;
  }

  scrollToBottom(): void {
    this.scrollOffset = 0;
    this.keepsTop = false;
  }

  /** Go to an offset from an earlier `getScrollOffset`; the next frame limits it to what there is. */
  setScrollOffset(offset: number): void {
    this.scrollOffset = Math.max(0, offset);
    this.keepsTop = false;
    this.transcript.forgetTop();
  }

  scrollToTop(): void {
    this.scrollOffset = this.lastFrame?.maxScrollOffset ?? 0;
    this.keepsTop = true;
  }

  tickSpinner(): void {
    this.spinnerTick = (this.spinnerTick + 1) % SPINNER_FRAMES.length;
  }

  getSpinnerTick(): number {
    return this.spinnerTick;
  }

  render(state: CompositorRenderState): ScreenFrame {
    const { cols, rows } = this.getSize();
    if (state.transcriptLines.length === 0) {
      this.transcript.forgetTop();
      this.clearTranscript();
    }
    // At the end, what is new shows by itself.
    const frame = buildScreenFrame(cols, rows, state, this.scrollOffset, this.spinnerTick, this.transcript, this.keepsTop && this.scrollOffset > 0);
    state.transformGrid?.(frame.grid);
    this.scrollOffset = frame.scrollOffset;
    this.lastFrame = frame;
    if (this.active) {
      const needClear =
        !this.frontBuffer
        || this.frontBuffer.width !== frame.grid.width
        || this.frontBuffer.height !== frame.grid.height;
      const out = this.diffEngine.diff(this.frontBuffer, frame.grid, frame.cursor, needClear);
      if (out) this.write(out);
      this.frontBuffer = frame.grid;
      this.frontBuffer.clearDirty();
    }
    return frame;
  }
}
