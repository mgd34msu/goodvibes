import { redactLocalText, StreamingSecretScrubber } from '@goodvibes/redaction';
import {
  adjustSplitIndexSafeUtf16,
  ANSI_CSI_RE,
  ANSI_TWO_BYTE_RE,
  applyToVtScreen,
  createVtScreenState,
  type EscapeStripState,
  isVtScreenAtFreshBottomLine,
  MAX_STREAM_VT_SCREEN_ROWS,
  MAX_VT_LINE_TRACK_CHARS,
  simulateVtSingleLine,
  sliceTailSafeUtf16,
  stripDangerousTerminalEscapesStreaming,
  VT_LINE_EDIT_CSI_RE,
  VT_LINE_EDIT_TWO_BYTE_RE,
  VT_VERTICAL_SCREEN_RE,
  type VtScreenState,
} from './sanitizer.ts';

export interface PtyStreamingRedactionState {
  buffer: string;
  rawTail: string;
  totalChars: number;
  pendingEsc?: boolean | undefined;
  pendingCsi?: string | undefined;
  pendingCharsetEsc?: '(' | ')' | undefined;
  inDangerousEscape?: boolean | undefined;
  inDangerousEscapeIsOsc?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
  inC1Csi?: boolean | undefined;
  scrubber?: StreamingSecretScrubber | undefined;
  lineStartScrubber?: StreamingSecretScrubber | undefined;
  latestSecrets?: readonly string[] | undefined;
  vtPendingCr?: boolean | undefined;
  vtLineRaw?: string | undefined;
  vtLineEmitted?: string | undefined;
  vtLineVisibleLen?: number | undefined;
  vtLineHasEdit?: boolean | undefined;
  vtLinePushedToScrubber?: boolean | undefined;
  vtLineTruncated?: boolean | undefined;
  vtLineEvictedInPem?: boolean | undefined;
  vtLineEvictedQuoteChar?: '"' | "'" | undefined;
  vtLineEvictedQuoteEscaped?: boolean | undefined;
  vtLineStartInPemBlock?: boolean | undefined;
  vtInPemBlock?: boolean | undefined;
  vtCommittedTail?: string | undefined;
  vtOpenQuoteChar?: '"' | "'" | undefined;
  vtOpenQuoteEscaped?: boolean | undefined;
  vtPartialPending?: string | undefined;
  vtScreen?: VtScreenState | undefined;
  vtScreenUsedVerticalEdit?: boolean | undefined;
  hasRedactedVtEdit?: boolean | undefined;
}

const MIN_VT_COMMITTED_TAIL_CHARS = 8 * 1024;
const PEM_BEGIN_LINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_LINE_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const ASSIGN_KEY_PREFIX_SRC =
  '(?:["\'])?(?:[A-Za-z0-9_-]{0,48}[_-])?(?:api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|(?:set[_-])?cookie|(?:proxy[_-])?authorization|credentials?|secret|token)\\b(?:["\'])?\\s*[:=]\\s*';
const OPEN_ASSIGN_DQUOTE_RE = new RegExp(`${ASSIGN_KEY_PREFIX_SRC}("(?:\\\\[\\s\\S]|[^"\\\\])*\\\\?)$`, 'i');
const OPEN_ASSIGN_SQUOTE_RE = new RegExp(`${ASSIGN_KEY_PREFIX_SRC}('(?:\\\\[\\s\\S]|[^'\\\\])*\\\\?)$`, 'i');
const SHELL_PROMPT_PATH_AFTER_COLON_RE = /^\s*(?:~\/|\/)[^\r\n]*[$#%>]\s+$/;

function updatePemBlockState(initialInPem: boolean, text: string): boolean {
  let inPem = initialInPem;
  let pos = 0;
  while (pos < text.length) {
    const slice = text.slice(pos);
    const re = inPem ? PEM_END_LINE_RE : PEM_BEGIN_LINE_RE;
    const match = re.exec(slice);
    if (!match) break;
    inPem = !inPem;
    pos += match.index + match[0].length;
  }
  return inPem;
}

function hasOddTrailingBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 92; i -= 1) {
    count += 1;
  }
  return (count & 1) === 1;
}

function detectOpenQuotedAssignment(text: string): { readonly quote: '"' | "'"; readonly escaped: boolean } | null {
  const dq = OPEN_ASSIGN_DQUOTE_RE.exec(text);
  const sq = OPEN_ASSIGN_SQUOTE_RE.exec(text);
  const hasDq = Boolean(dq && dq[1]);
  const hasSq = Boolean(sq && sq[1]);
  if (hasDq && hasSq) {
    // Earlier opener wins because an inner opposite quote is literal content inside the outer quote.
    if (dq!.index <= sq!.index) {
      return { quote: '"', escaped: hasOddTrailingBackslashes(dq![1]!) };
    }
    return { quote: "'", escaped: hasOddTrailingBackslashes(sq![1]!) };
  }
  if (hasDq) {
    return { quote: '"', escaped: hasOddTrailingBackslashes(dq![1]!) };
  }
  if (hasSq) {
    return { quote: "'", escaped: hasOddTrailingBackslashes(sq![1]!) };
  }
  return null;
}

function advanceOpenQuotedState(streamState: EscapeStripState, plainText: string): void {
  let remaining = plainText;
  if (streamState.vtOpenQuoteChar) {
    const quote = streamState.vtOpenQuoteChar;
    let escaped = streamState.vtOpenQuoteEscaped === true;
    let closedAt = -1;
    for (let i = 0; i < remaining.length; i += 1) {
      const ch = remaining[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        closedAt = i;
        break;
      }
    }
    if (closedAt === -1) {
      streamState.vtOpenQuoteEscaped = escaped;
      return;
    }
    streamState.vtOpenQuoteChar = undefined;
    streamState.vtOpenQuoteEscaped = false;
    remaining = remaining.slice(closedAt + 1);
  }
  const opened = detectOpenQuotedAssignment(remaining);
  if (opened) {
    streamState.vtOpenQuoteChar = opened.quote;
    streamState.vtOpenQuoteEscaped = opened.escaped;
  }
}

function createBoundScrubber(streamState: EscapeStripState): StreamingSecretScrubber {
  return new StreamingSecretScrubber({
    getSecretValues: () => streamState.latestSecrets ?? [],
  });
}

function ensureStreamScrubbers(
  streamState: EscapeStripState,
  extraSecrets?: readonly string[],
): { readonly scrubber: StreamingSecretScrubber; readonly lineStartScrubber: StreamingSecretScrubber } {
  streamState.latestSecrets = extraSecrets;
  if (!streamState.scrubber) {
    streamState.scrubber = createBoundScrubber(streamState);
  }
  if (!streamState.lineStartScrubber) {
    streamState.lineStartScrubber = createBoundScrubber(streamState);
  }
  return { scrubber: streamState.scrubber, lineStartScrubber: streamState.lineStartScrubber };
}

function compactVtLineRawIfNeeded(streamState: EscapeStripState): void {
  const raw = streamState.vtLineRaw ?? '';
  if (raw.length <= MAX_VT_LINE_TRACK_CHARS * 2) return;
  const simulated = simulateVtSingleLine(raw);
  if (simulated.length <= MAX_VT_LINE_TRACK_CHARS) {
    streamState.vtLineRaw = simulated;
    return;
  }
  let cut = simulated.length - MAX_VT_LINE_TRACK_CHARS;
  // Keep any PEM marker intact inside the retained suffix instead of splitting across `cut`.
  const pemWindowStart = Math.max(0, cut - 80);
  const pemWindowEnd = Math.min(simulated.length, cut + 80);
  const pemRel = simulated.slice(pemWindowStart, pemWindowEnd).indexOf('-----');
  if (pemRel !== -1) {
    const pemAbs = pemWindowStart + pemRel;
    if (pemAbs < cut) {
      cut = pemAbs;
    }
  }
  // Keep any `key = "` / `key = '` assignment opener intact inside the retained suffix.
  const assignWindowStart = Math.max(0, cut - 128);
  const assignWindow = simulated.slice(assignWindowStart, cut);
  const lastSep = Math.max(assignWindow.lastIndexOf('='), assignWindow.lastIndexOf(':'));
  if (lastSep !== -1) {
    cut = Math.max(0, assignWindowStart + lastSep - 64);
  }
  if (cut <= 0) {
    streamState.vtLineRaw = simulated;
    return;
  }
  const evicted = simulated.slice(0, cut);
  const kept = simulated.slice(cut);
  const baseInPem = streamState.vtLineTruncated
    ? (streamState.vtLineEvictedInPem ?? false)
    : (streamState.vtLineStartInPemBlock ?? false);
  const nextInPem = updatePemBlockState(baseInPem, evicted);
  streamState.vtLineEvictedInPem = nextInPem;
  if (!nextInPem) {
    const quoteTracker: EscapeStripState = {
      vtOpenQuoteChar: streamState.vtLineTruncated
        ? streamState.vtLineEvictedQuoteChar
        : streamState.vtOpenQuoteChar,
      vtOpenQuoteEscaped: streamState.vtLineTruncated
        ? streamState.vtLineEvictedQuoteEscaped
        : streamState.vtOpenQuoteEscaped,
    };
    advanceOpenQuotedState(quoteTracker, evicted);
    streamState.vtLineEvictedQuoteChar = quoteTracker.vtOpenQuoteChar;
    streamState.vtLineEvictedQuoteEscaped = quoteTracker.vtOpenQuoteEscaped;
  } else {
    streamState.vtLineEvictedQuoteChar = undefined;
    streamState.vtLineEvictedQuoteEscaped = false;
  }
  streamState.vtLineTruncated = true;
  streamState.vtLineRaw = kept;
}

function recordCommittedLine(
  streamState: EscapeStripState,
  committedLine: string,
  extraSecrets?: readonly string[],
): void {
  const hasLineTerminator = /\r?\n$/.test(committedLine);
  const lineBody = committedLine.replace(/\r?\n$/, '');
  const plain = simulateVtSingleLine(lineBody);
  const baseInPem = streamState.vtLineTruncated
    ? (streamState.vtLineEvictedInPem ?? false)
    : (streamState.vtLineStartInPemBlock ?? false);
  const nextInPem = updatePemBlockState(baseInPem, plain);
  streamState.vtLineStartInPemBlock = nextInPem;
  streamState.vtInPemBlock = nextInPem;
  if (!nextInPem) {
    if (streamState.vtLineTruncated) {
      streamState.vtOpenQuoteChar = streamState.vtLineEvictedQuoteChar;
      streamState.vtOpenQuoteEscaped = streamState.vtLineEvictedQuoteEscaped;
    }
    advanceOpenQuotedState(streamState, plain);
    // A trailing newline consumes any trailing backslash escape in StreamingSecretScrubber's
    // quoted-assignment swallow loop, so the next line never starts in escaped state.
    if (hasLineTerminator) {
      streamState.vtOpenQuoteEscaped = false;
    }
  } else {
    streamState.vtOpenQuoteChar = undefined;
    streamState.vtOpenQuoteEscaped = false;
  }
  let maxSecretLen = 0;
  if (extraSecrets) {
    for (const s of extraSecrets) {
      if (s.length > maxSecretLen) maxSecretLen = s.length;
    }
  }
  const tailCap = Math.max(MIN_VT_COMMITTED_TAIL_CHARS, maxSecretLen + 512);
  const nextTail = `${streamState.vtCommittedTail ?? ''}${committedLine}`;
  streamState.vtCommittedTail = sliceTailSafeUtf16(nextTail, tailCap);
}

function rebuildBackupLineStartScrubber(streamState: EscapeStripState): StreamingSecretScrubber {
  const backup = createBoundScrubber(streamState);
  const tail = streamState.vtCommittedTail ?? '';
  const tailPlain = tail.split(/\r?\n/).map((line) => simulateVtSingleLine(line)).join('\n');
  const tailOpenQuote = detectOpenQuotedAssignment(tailPlain);
  if (streamState.vtLineStartInPemBlock && !updatePemBlockState(false, tailPlain)) {
    backup.push('-----BEGIN PRIVATE KEY-----\n');
  } else if (streamState.vtOpenQuoteChar && tailOpenQuote?.quote !== streamState.vtOpenQuoteChar) {
    // Enter O(1)-memory multi-line quoted-assignment swallow mode for the true outer quote
    // before replaying the bounded tail (even when tail contains an inner opposite-quote assignment).
    backup.push(`secret=${streamState.vtOpenQuoteChar}${'x'.repeat(4200)}\n`);
  }
  if (tail.length > 0) {
    backup.push(tail);
  }
  return backup;
}

function appendRedactedToState(
  state: PtyStreamingRedactionState,
  emitted: string,
  maxBufferChars: number,
): string {
  if (!emitted) return '';
  state.buffer += emitted;
  state.totalChars += emitted.length;
  if (state.buffer.length > maxBufferChars) {
    state.buffer = sliceTailSafeUtf16(state.buffer, maxBufferChars);
  }
  return emitted;
}

function resetVtLineState(streamState: EscapeStripState): void {
  streamState.vtLineRaw = '';
  streamState.vtLineEmitted = '';
  streamState.vtLineVisibleLen = 0;
  streamState.vtLineHasEdit = false;
  streamState.vtLinePushedToScrubber = false;
  streamState.vtLineTruncated = false;
  streamState.vtLineEvictedInPem = false;
  streamState.vtLineEvictedQuoteChar = undefined;
  streamState.vtLineEvictedQuoteEscaped = false;
  streamState.vtPartialPending = '';
}

/**
 * Find the earliest index in an unterminated line segment (`segBody`, no `\n` yet) where a
 * secret-like assignment value or obfuscated token begins so a subsequent chunk's `\b` /
 * `\x1b[D` / `\x1b[P` edit cannot retroactively turn an already-emitted decoy string
 * (e.g. `passXword=SuperSecretValue123456` or `ghXp_...`) into a leaked secret.
 * Preserves immediate emission of interactive prompts (`$ `, `prompt> `, `prefix:`) and short text.
 */
function findPartialLineHoldbackStart(segBody: string, priorLineRaw: string): number {
  const priorPlain = priorLineRaw.replace(ANSI_CSI_RE, '').replace(ANSI_TWO_BYTE_RE, '');
  const priorAssignIdx = Math.max(priorPlain.lastIndexOf('='), priorPlain.lastIndexOf(':'));
  if (priorAssignIdx !== -1) {
    const afterPrior = `${priorPlain.slice(priorAssignIdx + 1)}${segBody.replace(ANSI_CSI_RE, '').replace(ANSI_TWO_BYTE_RE, '')}`;
    if (afterPrior.trim().length > 0 && !SHELL_PROMPT_PATH_AFTER_COLON_RE.test(afterPrior)) {
      return 0;
    }
  }

  let earliestHold = segBody.length;
  let tokenStartRaw = -1;
  let tokenVisible = '';

  const flushToken = (): void => {
    if (tokenStartRaw !== -1 && tokenVisible.length >= 10) {
      const hasDigit = /\d/.test(tokenVisible);
      const hasPunct = /[_+/\-.]/.test(tokenVisible);
      const hasMixedCase = /[a-z]/.test(tokenVisible) && /[A-Z]/.test(tokenVisible);
      if (hasDigit || hasPunct || hasMixedCase) {
        if (tokenStartRaw < earliestHold) {
          earliestHold = tokenStartRaw;
        }
      }
    }
    tokenStartRaw = -1;
    tokenVisible = '';
  };

  for (let i = 0; i < segBody.length; i += 1) {
    const ch = segBody[i]!;
    if (ch === '\x1b') {
      const next = segBody[i + 1];
      if (next === '[') {
        let j = i + 2;
        while (j < segBody.length) {
          const code = segBody.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) break;
          j += 1;
        }
        i = j < segBody.length ? j : segBody.length - 1;
        continue;
      }
      if (next !== undefined) {
        i += (next === '(' || next === ')') ? 2 : 1;
        continue;
      }
      continue;
    }

    if (ch === '=' || ch === ':') {
      // Hold back non-empty values right after `=` or `:` (preserving the `key=` / `prefix:` prefix),
      // while allowing classic shell prompts like `user@host:~/proj$ ` to emit immediately.
      let valStart = i + 1;
      while (valStart < segBody.length && (segBody[valStart] === ' ' || segBody[valStart] === '\t')) {
        valStart += 1;
      }
      if (valStart < segBody.length) {
        const restPlain = segBody.slice(i + 1).replace(ANSI_CSI_RE, '').replace(ANSI_TWO_BYTE_RE, '');
        if (!(ch === ':' && SHELL_PROMPT_PATH_AFTER_COLON_RE.test(restPlain))) {
          if (valStart < earliestHold) {
            earliestHold = valStart;
          }
        }
      }
      flushToken();
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }

    if (tokenStartRaw === -1) {
      tokenStartRaw = i;
    }
    tokenVisible += ch;
  }
  flushToken();

  return earliestHold;
}

function emitSingleLineOverwrite(prevVisibleLen: number, targetWithEnding: string): string {
  const endingMatch = /\r?\n$/.exec(targetWithEnding);
  const ending = endingMatch ? endingMatch[0] : '';
  const body = ending ? targetWithEnding.slice(0, -ending.length) : targetWithEnding;
  if (body.length === 0 && ending.length === 0) {
    return prevVisibleLen > 0 ? `\r${' '.repeat(prevVisibleLen)}\r` : '';
  }
  const padLen = Math.max(0, prevVisibleLen - simulateVtSingleLine(body).length);
  return `\r${body}${' '.repeat(padLen)}${ending}`;
}

function emitEditedScrubberOutput(
  streamState: EscapeStripState,
  redacted: string,
): string {
  const prevEmitted = streamState.vtLineEmitted ?? '';
  const prevVisibleLen = streamState.vtLineVisibleLen ?? 0;
  if (prevEmitted.length === 0) {
    return redacted;
  }
  if (redacted.startsWith(prevEmitted)) {
    return redacted.slice(prevEmitted.length);
  }
  const lastNl = prevEmitted.lastIndexOf('\n');
  if (lastNl !== -1) {
    const priorPrefix = prevEmitted.slice(0, lastNl + 1);
    const curPrev = prevEmitted.slice(lastNl + 1);
    if (redacted.startsWith(priorPrefix)) {
      const curRedacted = redacted.slice(priorPrefix.length);
      if (curPrev.length === 0) return curRedacted;
      if (curRedacted.startsWith(curPrev)) return curRedacted.slice(curPrev.length);
      return emitSingleLineOverwrite(simulateVtSingleLine(curPrev).length, curRedacted);
    }
  }
  return emitSingleLineOverwrite(prevVisibleLen, redacted);
}

/**
 * Pure incremental cross-chunk secret redactor for streaming PTY output.
 * Uses `StreamingSecretScrubber` holdback plus stateful cross-chunk VT line-editing
 * tracking (`\b`, standalone `\r`, and CSI cursor-edit sequences) with a line-start
 * checkpoint scrubber so cross-line secrets (multi-line assignments, multi-line exact
 * vault secrets, payment cards, and concatenated PEM private keys) NEVER leak across
 * VT line edits into live `pty.output` events or persisted SQLite `EventSink` rows,
 * while keeping `totalChars` strictly monotonic and aligned with `state.buffer`.
 */
export function applyStreamingChunkRedaction(
  state: PtyStreamingRedactionState,
  decoded: string,
  maxBufferChars: number,
  extraSecrets?: readonly string[],
  escapeState?: EscapeStripState,
  scrubberOverride?: StreamingSecretScrubber,
): string {
  const streamState: EscapeStripState = escapeState ?? state;
  state.latestSecrets = extraSecrets;
  streamState.latestSecrets = extraSecrets;

  let safeDecoded = stripDangerousTerminalEscapesStreaming(streamState, decoded);
  if (!safeDecoded) return '';

  if (streamState.vtPendingCr) {
    streamState.vtPendingCr = false;
    safeDecoded = `\r${safeDecoded}`;
  }
  if (safeDecoded.endsWith('\r')) {
    streamState.vtPendingCr = true;
    safeDecoded = safeDecoded.slice(0, -1);
  }
  if (!safeDecoded) return '';

  // Maintain a bounded 2D VT screen buffer so vertical cursor movements (`\x1b[1A`, `\x1b[1B`,
  // `\x1b[1E`, `\x1b[1F`, `\x1b[r;cH`, `\x1b[d`, `\x1b[L`/`M`/`S`/`T`, `\x1bM`, or cross-line
  // `\x1b[s`/`\x1b[u` and `\x1b7`/`\x1b8`) cannot assemble or reveal secrets across rows,
  // including when the vertical move and the secret completion arrive in separate chunks.
  if (!streamState.vtScreen) {
    streamState.vtScreen = createVtScreenState();
  }
  const screenUpdate = applyToVtScreen(streamState.vtScreen, safeDecoded, MAX_STREAM_VT_SCREEN_ROWS);
  if (screenUpdate.movedVertically || VT_VERTICAL_SCREEN_RE.test(safeDecoded)) {
    streamState.vtScreenUsedVerticalEdit = true;
  }
  const vtScreenNeedsCheck = screenUpdate.movedVertically || streamState.vtScreenUsedVerticalEdit === true;
  const returnedToFreshBottom =
    safeDecoded.endsWith('\n') && isVtScreenAtFreshBottomLine(streamState.vtScreen);
  if (vtScreenNeedsCheck) {
    const screenText = streamState.vtScreen.rows.map((r) => r.join('')).join('\n');
    const redactedScreenText = redactLocalText(screenText, extraSecrets);
    let anyTouchedRowRedacted = redactedScreenText !== screenText;
    const redactedRowsOut: string[] = [];
    const sortedTouched = [...screenUpdate.touchedRows].sort((a, b) => a - b);
    for (const rIdx of sortedTouched) {
      const rowText = (streamState.vtScreen.rows[rIdx] ?? []).join('');
      const redactedRow = redactLocalText(rowText, extraSecrets);
      if (redactedRow !== rowText) {
        anyTouchedRowRedacted = true;
      }
    }
    if (anyTouchedRowRedacted) {
      state.hasRedactedVtEdit = true;
      const redactedAllRows = redactedScreenText.split('\n');
      for (let r = 0; r < streamState.vtScreen.rows.length; r += 1) {
        const replacement = redactLocalText(redactedAllRows[r] ?? '', extraSecrets);
        streamState.vtScreen.rows[r] = [...replacement];
      }
      for (const rIdx of sortedTouched) {
        const redactedRow = (streamState.vtScreen.rows[rIdx] ?? []).join('');
        if (redactedRow.length > 0) {
          redactedRowsOut.push(redactedRow);
        }
      }
      const trailingNl = safeDecoded.endsWith('\n') ? '\n' : '';
      const replacementOut = redactedRowsOut.length > 0
        ? `\r${redactedRowsOut.join('\n')}${trailingNl}`
        : `\r[REDACTED]${trailingNl}`;
      recordCommittedLine(streamState, replacementOut, extraSecrets);
      resetVtLineState(streamState);
      if (returnedToFreshBottom) {
        streamState.vtScreenUsedVerticalEdit = false;
      }
      if (!scrubberOverride) {
        streamState.scrubber = rebuildBackupLineStartScrubber(streamState);
        streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
      }
      state.rawTail = '';
      return appendRedactedToState(state, replacementOut, maxBufferChars);
    }
  }

  let totalEmitted = '';
  let segStart = 0;
  while (segStart <= safeDecoded.length) {
    const nlIdx = safeDecoded.indexOf('\n', segStart);
    const hasNewline = nlIdx !== -1;
    let segBody: string;
    let lineEnding: string;
    if (hasNewline) {
      if (nlIdx > segStart && safeDecoded[nlIdx - 1] === '\r') {
        segBody = safeDecoded.slice(segStart, nlIdx - 1);
        lineEnding = '\r\n';
      } else {
        segBody = safeDecoded.slice(segStart, nlIdx);
        lineEnding = '\n';
      }
      segStart = nlIdx + 1;
    } else {
      segBody = safeDecoded.slice(segStart);
      lineEnding = '';
      segStart = safeDecoded.length + 1;
    }

    if (!segBody && !lineEnding) {
      break;
    }

    const priorLineRaw = streamState.vtLineRaw ?? '';
    streamState.vtLineRaw = `${priorLineRaw}${segBody}`;
    const hasEditInSeg =
      segBody.includes('\b')
      || segBody.includes('\r')
      || streamState.vtScreenUsedVerticalEdit === true
      || VT_LINE_EDIT_CSI_RE.test(streamState.vtLineRaw)
      || VT_LINE_EDIT_TWO_BYTE_RE.test(streamState.vtLineRaw);
    if (!lineEnding && streamState.vtLineRaw.length > MAX_VT_LINE_TRACK_CHARS * 2) {
      compactVtLineRawIfNeeded(streamState);
    }

    if (!streamState.vtLineHasEdit && !hasEditInSeg) {
      const scrubbers = scrubberOverride ? null : ensureStreamScrubbers(streamState, extraSecrets);
      const activeScrubber = scrubberOverride ?? scrubbers!.scrubber;
      if (lineEnding) {
        const piece = `${streamState.vtPartialPending ?? ''}${segBody}${lineEnding}`;
        streamState.vtPartialPending = '';
        const emitted = activeScrubber.push(piece);
        const committedLine = `${streamState.vtLineRaw}${lineEnding}`;
        const wasTruncated = streamState.vtLineTruncated === true;
        recordCommittedLine(streamState, committedLine, extraSecrets);
        if (scrubbers) {
          if (wasTruncated) {
            streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
          } else {
            scrubbers.lineStartScrubber.push(committedLine);
          }
        }
        resetVtLineState(streamState);
        totalEmitted += emitted;
      } else {
        let toPushNow = '';
        if (streamState.vtPartialPending && streamState.vtPartialPending.length > 0) {
          streamState.vtPartialPending += segBody;
          if (streamState.vtPartialPending.length > MAX_VT_LINE_TRACK_CHARS) {
            const rawOverflowLen = streamState.vtPartialPending.length - MAX_VT_LINE_TRACK_CHARS;
            const overflowLen = adjustSplitIndexSafeUtf16(streamState.vtPartialPending, rawOverflowLen, 1);
            toPushNow = streamState.vtPartialPending.slice(0, overflowLen);
            streamState.vtPartialPending = streamState.vtPartialPending.slice(overflowLen);
          }
        } else {
          const holdStart = findPartialLineHoldbackStart(segBody, priorLineRaw);
          if (holdStart < segBody.length) {
            toPushNow = segBody.slice(0, holdStart);
            streamState.vtPartialPending = segBody.slice(holdStart);
          } else {
            toPushNow = segBody;
          }
        }
        const emitted = toPushNow ? activeScrubber.push(toPushNow) : '';
        if (toPushNow) {
          streamState.vtLinePushedToScrubber = true;
        }
        if (streamState.vtLineRaw.includes('-----') || streamState.vtLineStartInPemBlock || streamState.vtLineEvictedInPem) {
          const baseInPem = streamState.vtLineTruncated
            ? (streamState.vtLineEvictedInPem ?? false)
            : (streamState.vtLineStartInPemBlock ?? false);
          streamState.vtInPemBlock = updatePemBlockState(
            baseInPem,
            simulateVtSingleLine(streamState.vtLineRaw),
          );
        }
        if (emitted) {
          const nextEmitted = sliceTailSafeUtf16(`${streamState.vtLineEmitted ?? ''}${emitted}`, MAX_VT_LINE_TRACK_CHARS);
          streamState.vtLineEmitted = nextEmitted;
          streamState.vtLineVisibleLen = Math.max(
            streamState.vtLineVisibleLen ?? 0,
            simulateVtSingleLine(nextEmitted).length,
          );
        }
        totalEmitted += emitted;
      }
    } else {
      streamState.vtLineHasEdit = true;
      streamState.vtPartialPending = '';
      const plainLine = simulateVtSingleLine(streamState.vtLineRaw);
      if (plainLine.includes('-----') || streamState.vtLineStartInPemBlock || streamState.vtLineEvictedInPem) {
        const baseInPem = streamState.vtLineTruncated
          ? (streamState.vtLineEvictedInPem ?? false)
          : (streamState.vtLineStartInPemBlock ?? false);
        streamState.vtInPemBlock = updatePemBlockState(baseInPem, plainLine);
      }
      if (lineEnding) {
        const finalInput = `${plainLine}${lineEnding}`;
        const wasTruncated = streamState.vtLineTruncated === true;
        const evictedInPem = streamState.vtLineEvictedInPem === true;
        const evictedQuote = streamState.vtLineEvictedQuoteChar;
        const startInPem = streamState.vtLineStartInPemBlock === true;
        const startQuote = streamState.vtOpenQuoteChar;
        let redacted: string;
        if (scrubberOverride) {
          redacted = scrubberOverride.push(finalInput);
          recordCommittedLine(streamState, finalInput, extraSecrets);
        } else {
          const { scrubber, lineStartScrubber } = ensureStreamScrubbers(streamState, extraSecrets);
          if (!streamState.vtLinePushedToScrubber) {
            // Zero bytes of this edited line were pushed to `scrubber` yet, so both live scrubbers
            // retain exact cross-line state from every preceding line without rebuilding.
            if (wasTruncated) {
              if (evictedInPem && !startInPem) {
                scrubber.push('-----BEGIN PRIVATE KEY-----\n');
              } else if (evictedQuote && evictedQuote !== startQuote) {
                scrubber.push(`secret=${evictedQuote}${'x'.repeat(4200)}\n`);
              }
            }
            redacted = scrubber.push(finalInput);
            recordCommittedLine(streamState, finalInput, extraSecrets);
            if (wasTruncated) {
              streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
            } else {
              lineStartScrubber.push(finalInput);
            }
          } else {
            // Earlier partial bytes of this line were pushed to `scrubber` before the edit arrived.
            // Push the reconstructed visible line through the clean `lineStartScrubber` checkpoint,
            // promote it to `scrubber`, and re-hydrate a fresh backup checkpoint scrubber.
            if (wasTruncated) {
              if (evictedInPem && !startInPem) {
                lineStartScrubber.push('-----BEGIN PRIVATE KEY-----\n');
              } else if (evictedQuote && evictedQuote !== startQuote) {
                lineStartScrubber.push(`secret=${evictedQuote}${'x'.repeat(4200)}\n`);
              }
            }
            redacted = lineStartScrubber.push(finalInput);
            streamState.scrubber = lineStartScrubber;
            recordCommittedLine(streamState, finalInput, extraSecrets);
            streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
          }
        }
        if (redacted !== finalInput) {
          state.hasRedactedVtEdit = true;
        }
        totalEmitted += emitEditedScrubberOutput(streamState, redacted);
        resetVtLineState(streamState);
      }
    }

    if (!hasNewline) break;
  }

  if (returnedToFreshBottom) {
    streamState.vtScreenUsedVerticalEdit = false;
  }
  state.rawTail = '';
  return appendRedactedToState(state, totalEmitted, maxBufferChars);
}

/**
 * Flush any held-back non-secret tail from the streaming scrubber when a stream
 * or PTY process reaches EOF.
 */
export function flushStreamingChunkRedaction(
  state: PtyStreamingRedactionState,
  maxBufferChars: number,
  extraSecrets?: readonly string[],
  scrubberOverride?: StreamingSecretScrubber,
  escapeState?: EscapeStripState,
): string {
  const streamState: EscapeStripState = escapeState ?? state;
  state.latestSecrets = extraSecrets;
  streamState.latestSecrets = extraSecrets;
  // Drop any truncated trailing escape/CSI/charset sequences at EOF so they never leak raw fragments.
  streamState.pendingEsc = false;
  streamState.pendingCsi = undefined;
  streamState.pendingCharsetEsc = undefined;
  streamState.inC1Csi = false;
  streamState.inDangerousEscape = false;
  streamState.inDangerousEscapeIsOsc = false;
  streamState.dangerousEscapeSawEsc = false;
  let totalFlushed = '';

  if (streamState.vtScreenUsedVerticalEdit && streamState.vtScreen) {
    const screenText = streamState.vtScreen.rows.map((r) => r.join('')).join('\n');
    const redactedScreenText = redactLocalText(screenText, extraSecrets);
    if (redactedScreenText !== screenText) {
      state.hasRedactedVtEdit = true;
      const activeRowText = (streamState.vtScreen.rows[streamState.vtScreen.row] ?? []).join('');
      const redactedActiveRow = redactLocalText(activeRowText, extraSecrets);
      const redactedAllRows = redactedScreenText.split('\n');
      const replacementRow = redactLocalText(redactedAllRows[streamState.vtScreen.row] ?? redactedActiveRow, extraSecrets);
      totalFlushed += replacementRow.length > 0 ? `\r${replacementRow}` : '\r[REDACTED]';
      resetVtLineState(streamState);
      streamState.vtPendingCr = false;
      streamState.vtCommittedTail = '';
      streamState.vtLineStartInPemBlock = false;
      streamState.vtInPemBlock = false;
      streamState.vtOpenQuoteChar = undefined;
      streamState.vtOpenQuoteEscaped = false;
      streamState.vtScreen = undefined;
      streamState.vtScreenUsedVerticalEdit = false;
      state.rawTail = '';
      return appendRedactedToState(state, totalFlushed, maxBufferChars);
    }
  }

  if (streamState.vtLineHasEdit) {
    const pendingCr = streamState.vtPendingCr ? '\r' : '';
    streamState.vtPendingCr = false;
    streamState.vtPartialPending = '';
    const plainLine = simulateVtSingleLine(`${streamState.vtLineRaw ?? ''}${pendingCr}`);
    if (scrubberOverride) {
      const redacted = scrubberOverride.push(plainLine) + scrubberOverride.flush();
      if (redacted !== plainLine) {
        state.hasRedactedVtEdit = true;
      }
      totalFlushed += emitEditedScrubberOutput(streamState, redacted);
    } else {
      const { scrubber, lineStartScrubber } = ensureStreamScrubbers(streamState, extraSecrets);
      const cleanScrubber = streamState.vtLinePushedToScrubber ? lineStartScrubber : scrubber;
      if (streamState.vtLineTruncated) {
        if (streamState.vtLineEvictedInPem && !streamState.vtLineStartInPemBlock) {
          cleanScrubber.push('-----BEGIN PRIVATE KEY-----\n');
        } else if (streamState.vtLineEvictedQuoteChar && streamState.vtLineEvictedQuoteChar !== streamState.vtOpenQuoteChar) {
          cleanScrubber.push(`secret=${streamState.vtLineEvictedQuoteChar}${'x'.repeat(4200)}\n`);
        }
      }
      const redacted = cleanScrubber.push(plainLine) + cleanScrubber.flush();
      if (redacted !== plainLine) {
        state.hasRedactedVtEdit = true;
      }
      totalFlushed += emitEditedScrubberOutput(streamState, redacted);
      streamState.scrubber = cleanScrubber;
      streamState.lineStartScrubber = undefined;
    }
    resetVtLineState(streamState);
  } else {
    const scrubber = scrubberOverride ?? streamState.scrubber;
    const partialPending = streamState.vtPartialPending ?? '';
    streamState.vtPartialPending = '';
    if (partialPending) {
      const activeScrubber = scrubber ?? ensureStreamScrubbers(streamState, extraSecrets).scrubber;
      totalFlushed += activeScrubber.push(partialPending);
    }
    const effectiveScrubber = scrubberOverride ?? streamState.scrubber;
    if (streamState.vtPendingCr) {
      streamState.vtPendingCr = false;
      if (effectiveScrubber) {
        totalFlushed += effectiveScrubber.push('\r');
      } else {
        totalFlushed += '\r';
      }
    }
    if (effectiveScrubber) {
      totalFlushed += effectiveScrubber.flush();
    }
    if (!scrubberOverride) {
      streamState.lineStartScrubber = undefined;
    }
    resetVtLineState(streamState);
  }

  streamState.vtCommittedTail = '';
  streamState.vtLineStartInPemBlock = false;
  streamState.vtInPemBlock = false;
  streamState.vtOpenQuoteChar = undefined;
  streamState.vtOpenQuoteEscaped = false;
  streamState.vtScreen = undefined;
  streamState.vtScreenUsedVerticalEdit = false;
  state.rawTail = '';
  return appendRedactedToState(state, totalFlushed, maxBufferChars);
}
