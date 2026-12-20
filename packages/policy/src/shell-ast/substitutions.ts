/**
 * Embedded shell substitution, arithmetic-slice, compound-array subscript,
 * prompt-transform (`${var@P}`), and indirect parameter target extractors.
 */

import {
  decodeAnsiCBody,
  findAnsiCQuoteClose,
  findBacktickClose,
  getNoForkCmdSubBodyStart,
  isNoForkCmdSubStart,
  lineContinuationLength,
  skipLineContinuations,
  unescapeBacktickBody,
} from './quoting.ts';
import { memoHasBudgetExceeded, pinParenMemo, unpinParenMemo } from './delimiter-memo.ts';
import {
  findArithmeticParenClose,
  findArrayAssignmentSubscriptClose,
  findBalancedBracketSubscriptClose,
  findBalancedParenClose,
  findDollarParenClose,
  findParamExpansionClose,
} from './delimiters.ts';

/**
 * Pure quote/ANSI-C value decoder matching `parseShellWord(raw).value` without
 * re-entering substitution extraction or brace/glob classification.
 */
function decodeShellWordValue(raw: string): string {
  const rawMemo = pinParenMemo(raw);
  try {
    let value = '';
    let i = 0;
    while (i < raw.length) {
      const cont = lineContinuationLength(raw, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      const ch = raw[i]!;
      if (ch === '\\' && i + 1 < raw.length) {
        value += raw[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(raw, i + 1);
        const nextCh = raw[afterDollar];
        if (nextCh === '$') {
          value += '$$';
          i = afterDollar + 1;
          continue;
        }
        if (nextCh === "'") {
          const close = findAnsiCQuoteClose(raw, afterDollar + 1);
          if (close >= 0) {
            value += decodeAnsiCBody(raw.slice(afterDollar + 1, close));
            i = close + 1;
            continue;
          }
        }
        if (nextCh === '"') {
          i = afterDollar;
          continue;
        }
        if (nextCh === '(') {
          const afterOpen = skipLineContinuations(raw, afterDollar + 1);
          if (raw[afterOpen] === '(') {
            const close = findArithmeticParenClose(raw, afterDollar);
            if (close >= 0) {
              value += raw.slice(i, close + 1);
              i = close + 1;
              continue;
            }
          }
          const close = findBalancedParenClose(raw, afterDollar);
          if (close >= 0) {
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        if (nextCh === '{') {
          const close = findParamExpansionClose(raw, afterDollar);
          if (close >= 0) {
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
      }
      if (ch === "'") {
        const close = raw.indexOf("'", i + 1);
        if (close >= 0) {
          value += raw.slice(i + 1, close);
          i = close + 1;
          continue;
        }
        value += raw.slice(i + 1);
        break;
      }
      if (ch === '"') {
        i += 1;
        while (i < raw.length && raw[i] !== '"') {
          const dcont = lineContinuationLength(raw, i);
          if (dcont > 0) {
            i += dcont;
            continue;
          }
          const dch = raw[i]!;
          if (dch === '\\' && i + 1 < raw.length) {
            const next = raw[i + 1]!;
            if (next === '$' || next === '`' || next === '"' || next === '\\') {
              value += next;
            } else {
              value += `\\${next}`;
            }
            i += 2;
            continue;
          }
          if (dch === '$') {
            const afterDollar = skipLineContinuations(raw, i + 1);
            const nextCh = raw[afterDollar];
            if (nextCh === '$') {
              value += '$$';
              i = afterDollar + 1;
              continue;
            }
            if (nextCh === '(') {
              const afterOpen = skipLineContinuations(raw, afterDollar + 1);
              if (raw[afterOpen] === '(') {
                const close = findArithmeticParenClose(raw, afterDollar);
                if (close >= 0) {
                  value += raw.slice(i, close + 1);
                  i = close + 1;
                  continue;
                }
              }
              const close = findBalancedParenClose(raw, afterDollar);
              if (close >= 0) {
                value += raw.slice(i, close + 1);
                i = close + 1;
                continue;
              }
            }
            if (nextCh === '{') {
              const close = findParamExpansionClose(raw, afterDollar, true);
              if (close >= 0) {
                value += raw.slice(i, close + 1);
                i = close + 1;
                continue;
              }
            }
          }
          if (dch === '`') {
            const close = findBacktickClose(raw, i + 1);
            if (close >= 0) {
              value += raw.slice(i, close + 1);
              i = close + 1;
              continue;
            }
          }
          value += dch;
          i += 1;
        }
        if (i < raw.length && raw[i] === '"') i += 1;
        continue;
      }
      if (ch === '<' || ch === '>') {
        const afterDir = skipLineContinuations(raw, i + 1);
        if (raw[afterDir] === '(') {
          const close = findBalancedParenClose(raw, afterDir);
          if (close >= 0) {
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
      }
      if (ch === '`') {
        const close = findBacktickClose(raw, i + 1);
        if (close >= 0) {
          value += raw.slice(i, close + 1);
          i = close + 1;
          continue;
        }
      }
      value += ch;
      i += 1;
    }
    return value;
  } finally {
    unpinParenMemo(rawMemo);
  }
}


export function extractEmbeddedSubstitutions(
  body: string,
  out: string[],
  depth = 0,
  allowSingleQuotes = true,
  overflow?: { truncated: boolean },
  currentShellOut?: string[],
): void {
  if (!body) return;
  if (depth > 16) {
    if (overflow) overflow.truncated = true;
    return;
  }
  const memo = pinParenMemo(body);
  try {
  let i = 0;
  while (i < body.length) {
    const cont = lineContinuationLength(body, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(body, i + 1);
      const nextCh = body[afterDollar];
      if (nextCh === '$') {
        i = afterDollar + 1;
        continue;
      }
      if (allowSingleQuotes && nextCh === "'") {
        const close = findAnsiCQuoteClose(body, afterDollar + 1);
        i = close >= 0 ? close + 1 : body.length;
        continue;
      }
      if (nextCh === '(') {
        const afterOpen = skipLineContinuations(body, afterDollar + 1);
        if (body[afterOpen] === '(') {
          const close = findArithmeticParenClose(body, afterDollar);
          if (close >= 0) {
            let firstClose = close - 1;
            while (firstClose > afterOpen && body[firstClose] !== ')') firstClose -= 1;
            extractEmbeddedSubstitutions(body.slice(afterOpen + 1, firstClose), out, depth + 1, false, overflow, currentShellOut);
            i = close + 1;
            continue;
          }
        }
        const close = findBalancedParenClose(body, afterDollar);
        if (close >= 0) {
          const inner = body.slice(afterDollar + 1, close);
          if (inner.trim()) out.push(inner);
          i = close + 1;
          continue;
        }
        if (overflow) overflow.truncated = true;
      }
      if (nextCh === '{') {
        const noForkStart = getNoForkCmdSubBodyStart(body, afterDollar);
        const close = findParamExpansionClose(body, afterDollar, !allowSingleQuotes);
        if (close >= 0) {
          if (noForkStart >= 0) {
            const inner = body.slice(noForkStart, close);
            if (inner.trim()) (currentShellOut ?? out).push(inner);
          } else {
            const nestedBody = body.slice(afterDollar + 1, close);
            extractEmbeddedSubstitutions(nestedBody, out, depth + 1, allowSingleQuotes, overflow, currentShellOut);
            for (const arithSlice of extractParamArithmeticSlices(nestedBody, 0, !allowSingleQuotes)) {
              extractEmbeddedSubstitutions(arithSlice, out, depth + 1, false, overflow, currentShellOut);
            }
          }
          i = close + 1;
          continue;
        }
        if (overflow) overflow.truncated = true;
      }
    }
    if (allowSingleQuotes && ch === "'") {
      const close = body.indexOf("'", i + 1);
      i = close >= 0 ? close + 1 : body.length;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < body.length && body[i] !== '"') {
        const dcont = lineContinuationLength(body, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        if (body[i] === '\\' && i + 1 < body.length) {
          i += 2;
          continue;
        }
        if (body[i] === '$') {
          const afterDollar = skipLineContinuations(body, i + 1);
          const nextCh = body[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
            continue;
          }
          if (nextCh === '(') {
            const afterOpen = skipLineContinuations(body, afterDollar + 1);
            if (body[afterOpen] === '(') {
              const close = findArithmeticParenClose(body, afterDollar);
              if (close >= 0) {
                let firstClose = close - 1;
                while (firstClose > afterOpen && body[firstClose] !== ')') firstClose -= 1;
                extractEmbeddedSubstitutions(body.slice(afterOpen + 1, firstClose), out, depth + 1, false, overflow, currentShellOut);
                i = close + 1;
                continue;
              }
            }
            const close = findBalancedParenClose(body, afterDollar);
            if (close >= 0) {
              const inner = body.slice(afterDollar + 1, close);
              if (inner.trim()) out.push(inner);
              i = close + 1;
              continue;
            }
            if (overflow) overflow.truncated = true;
          }
          if (nextCh === '{') {
            const noForkStart = getNoForkCmdSubBodyStart(body, afterDollar);
            const close = findParamExpansionClose(body, afterDollar, true);
            if (close >= 0) {
              if (noForkStart >= 0) {
                const inner = body.slice(noForkStart, close);
                if (inner.trim()) (currentShellOut ?? out).push(inner);
              } else {
                const nestedBody = body.slice(afterDollar + 1, close);
                extractEmbeddedSubstitutions(nestedBody, out, depth + 1, false, overflow, currentShellOut);
                for (const arithSlice of extractParamArithmeticSlices(nestedBody, 0, true)) {
                  extractEmbeddedSubstitutions(arithSlice, out, depth + 1, false, overflow, currentShellOut);
                }
              }
              i = close + 1;
              continue;
            }
            if (overflow) overflow.truncated = true;
          }
        }
        if (body[i] === '`') {
          const close = findBacktickClose(body, i + 1);
          if (close >= 0) {
            const inner = unescapeBacktickBody(body.slice(i + 1, close), true);
            if (inner.trim()) out.push(inner);
            i = close + 1;
            continue;
          }
          if (overflow) overflow.truncated = true;
        }
        i += 1;
      }
      if (i < body.length) i += 1;
      continue;
    }
    if (ch === '`') {
      const close = findBacktickClose(body, i + 1);
      if (close >= 0) {
        const inner = unescapeBacktickBody(body.slice(i + 1, close), false);
        if (inner.trim()) out.push(inner);
        i = close + 1;
        continue;
      }
      if (overflow) overflow.truncated = true;
    }
    i += 1;
  }
  if (overflow && memoHasBudgetExceeded(memo)) {
    overflow.truncated = true;
  }
  } finally {
    unpinParenMemo(memo);
  }
}

/**
 * Extract command substitutions from an unquoted POSIX here-document body (or prompt string)
 * where neither `'` nor `"` suppresses `$()` / `` `...` `` / `${...}` / `$((...))` expansion and `#` is NOT a comment.
 */
export function extractUnquotedHeredocSubstitutions(
  rawBody: string,
  out: string[],
  overflow?: { truncated: boolean },
  currentShellOut?: string[],
): void {
  // In POSIX/bash unquoted here-documents, unescaped `\\\n` / `\\\r\n` is a line continuation,
  // while `\\\\` is an escaped literal backslash (`\\\\\n` stays `\\\\\n`, NOT `\`).
  let body = '';
  for (let k = 0; k < rawBody.length; ) {
    if (rawBody[k] === '\\' && rawBody[k + 1] === '\\') {
      body += '\\\\';
      k += 2;
      continue;
    }
    const cont = lineContinuationLength(rawBody, k);
    if (cont > 0) {
      k += cont;
      continue;
    }
    body += rawBody[k]!;
    k += 1;
  }
  const memo = pinParenMemo(body);
  try {
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === '$' || next === '`' || next === '\\' || next === '\n') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '$' && body[i + 1] === '$') {
      i += 2;
      continue;
    }
    if (ch === '$' && body[i + 1] === '(' && body[i + 2] === '(') {
      const close = findArithmeticParenClose(body, i + 1);
      if (close >= 0) {
        extractEmbeddedSubstitutions(body.slice(i + 3, close - 1), out, 1, false, overflow, currentShellOut);
        i = close + 1;
        continue;
      }
    }
    if (ch === '$' && body[i + 1] === '(') {
      const close = findBalancedParenClose(body, i + 1);
      if (close >= 0) {
        const inner = body.slice(i + 2, close);
        if (inner.trim()) out.push(inner);
        i = close + 1;
        continue;
      }
      if (overflow) overflow.truncated = true;
    }
    if (ch === '$' && body[i + 1] === '{') {
      const noForkStart = getNoForkCmdSubBodyStart(body, i + 1);
      const close = findParamExpansionClose(body, i + 1, true);
      if (close >= 0) {
        if (noForkStart >= 0) {
          const inner = body.slice(noForkStart, close);
          if (inner.trim()) (currentShellOut ?? out).push(inner);
        } else {
          const nestedBody = body.slice(i + 2, close);
          extractEmbeddedSubstitutions(nestedBody, out, 1, false, overflow, currentShellOut);
          for (const arithSlice of extractParamArithmeticSlices(nestedBody, 0, true)) {
            extractEmbeddedSubstitutions(arithSlice, out, 1, false, overflow, currentShellOut);
          }
        }
        i = close + 1;
        continue;
      }
      if (overflow) overflow.truncated = true;
    }
    if (ch === '`') {
      const close = findBacktickClose(body, i + 1);
      if (close >= 0) {
        const inner = unescapeBacktickBody(body.slice(i + 1, close), false);
        if (inner.trim()) out.push(inner);
        i = close + 1;
        continue;
      }
      if (overflow) overflow.truncated = true;
    }
    i += 1;
  }
  if (overflow && memoHasBudgetExceeded(memo)) {
    overflow.truncated = true;
  }
  } finally {
    unpinParenMemo(memo);
  }
}


export function extractParamArithmeticSlices(body: string, depth = 0, inDoubleQuotes = false): string[] {
  if (depth > 16) return [];
  const slices: string[] = [];
  let i = 0;
  if (body[i] === '#' || body[i] === '!') i += 1;
  if (i < body.length && /[A-Za-z_]/.test(body[i]!)) {
    i += 1;
    while (i < body.length && /[A-Za-z0-9_]/.test(body[i]!)) i += 1;
  } else if (i < body.length && /[0-9]/.test(body[i]!)) {
    i += 1;
    while (i < body.length && /[0-9]/.test(body[i]!)) i += 1;
  } else if (i < body.length && /[@*?#$!-]/.test(body[i]!)) {
    i += 1;
  } else {
    return slices;
  }
  if (body[i] === '[') {
    const start = i + 1;
    const close = findBalancedBracketSubscriptClose(body, i);
    const end = close >= 0 ? close : body.length;
    i = close >= 0 ? close + 1 : body.length;
    const sub = body.slice(start, end);
    if (sub && sub !== '@' && sub !== '*') {
      slices.push(sub);
      if (!inDoubleQuotes && sub.includes("$'")) {
        const decoded = decodeShellWordValue(sub);
        if (decoded && decoded !== sub) slices.push(decoded);
      }
    }
  }
  if (body[i] === ':') {
    const nextCh = body[i + 1];
    if (nextCh !== undefined && nextCh !== '-' && nextCh !== '=' && nextCh !== '+' && nextCh !== '?') {
      const rest = body.slice(i + 1);
      if (rest.trim().length > 0) {
        slices.push(rest);
        if (!inDoubleQuotes && rest.includes("$'")) {
          const decoded = decodeShellWordValue(rest);
          if (decoded.trim().length > 0 && decoded !== rest) slices.push(decoded);
        }
      }
    }
  }
  // Recurse into the parameter body remainder (e.g. `${y:-${a['b[$(cmd)]']}}`, `${y:-$(( x ))}`, `${y:-${a[HOME=1]}}`)
  if (i < body.length) {
    const nested = extractArithmeticExprsFromWord(body.slice(i), inDoubleQuotes, depth + 1, false);
    if (nested.length > 0) slices.push(...nested);
  }
  return slices;
}

/**
 * Extract all arithmetic expressions evaluated inside a shell word (`$((...))`, `${a[expr]}`, `${v:offset}`),
 * including arbitrarily nested expansions and unquoted here-document bodies (`heredocMode = true`).
 */
export function extractArithmeticExprsFromWord(
  raw: string,
  inDoubleQuotes = false,
  depth = 0,
  heredocMode = false,
): string[] {
  if (depth > 16) return [];
  const out: string[] = [];
  let source = raw;
  if (heredocMode) {
    let normalized = '';
    for (let k = 0; k < raw.length; ) {
      if (raw[k] === '\\' && raw[k + 1] === '\\') {
        normalized += '\\\\';
        k += 2;
        continue;
      }
      const cont = lineContinuationLength(raw, k);
      if (cont > 0) {
        k += cont;
        continue;
      }
      normalized += raw[k]!;
      k += 1;
    }
    source = normalized;
  }
  let i = 0;
  while (i < source.length) {
    if (!heredocMode) {
      const cont = lineContinuationLength(source, i);
      if (cont > 0) { i += cont; continue; }
    }
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < source.length) {
      if (heredocMode) {
        const next = source[i + 1]!;
        if (next === '$' || next === '`' || next === '\\' || next === '\n') {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(source, i + 1);
      const nextCh = source[afterDollar];
      if (nextCh === '$') {
        i = afterDollar + 1;
        continue;
      }
      if (!heredocMode && !inDoubleQuotes && nextCh === "'") {
        const c = findAnsiCQuoteClose(source, afterDollar + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (nextCh === '(') {
        const afterOpen = skipLineContinuations(source, afterDollar + 1);
        if (source[afterOpen] === '(') {
          const close = findArithmeticParenClose(source, afterDollar);
          if (close >= 0) {
            let firstClose = close - 1;
            while (firstClose > afterOpen && source[firstClose] !== ')') firstClose -= 1;
            const arithBody = source.slice(afterOpen + 1, firstClose);
            out.push(arithBody);
            out.push(...extractArithmeticExprsFromWord(arithBody, true, depth + 1, false));
            i = close + 1;
            continue;
          }
        }
      }
      if (nextCh === '{') {
        const isNoFork = isNoForkCmdSubStart(source, afterDollar);
        const close = findParamExpansionClose(source, afterDollar, heredocMode || inDoubleQuotes);
        if (close >= 0) {
          if (!isNoFork) {
            out.push(...extractParamArithmeticSlices(source.slice(afterDollar + 1, close), depth + 1, heredocMode || inDoubleQuotes));
          }
          i = close + 1;
          continue;
        }
      }
    }
    if (!heredocMode && !inDoubleQuotes) {
      if (ch === "'") {
        const c = source.indexOf("'", i + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < source.length && source[i] !== '"') {
          const dcont = lineContinuationLength(source, i);
          if (dcont > 0) { i += dcont; continue; }
          const dch = source[i]!;
          if (dch === '\\' && i + 1 < source.length) { i += 2; continue; }
          if (dch === '$') {
            const afterDollar = skipLineContinuations(source, i + 1);
            const nextCh = source[afterDollar];
            if (nextCh === '$') { i = afterDollar + 1; continue; }
            if (nextCh === '(') {
              const afterOpen = skipLineContinuations(source, afterDollar + 1);
              if (source[afterOpen] === '(') {
                const close = findArithmeticParenClose(source, afterDollar);
                if (close >= 0) {
                  let firstClose = close - 1;
                  while (firstClose > afterOpen && source[firstClose] !== ')') firstClose -= 1;
                  const arithBody = source.slice(afterOpen + 1, firstClose);
                  out.push(arithBody);
                  out.push(...extractArithmeticExprsFromWord(arithBody, true, depth + 1, false));
                  i = close + 1;
                  continue;
                }
              }
            }
            if (nextCh === '{') {
              const isNoFork = isNoForkCmdSubStart(source, afterDollar);
              const close = findParamExpansionClose(source, afterDollar, true);
              if (close >= 0) {
                if (!isNoFork) {
                  out.push(...extractParamArithmeticSlices(source.slice(afterDollar + 1, close), depth + 1, true));
                }
                i = close + 1;
                continue;
              }
            }
          }
          i += 1;
        }
        if (i < source.length) i += 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * Extract post-quote-removal arithmetic subscripts from a bash compound array literal
 * RHS like `(['b[$(cmd)]']=1 [0 + 'b[$(cmd)]']=1 [x]=2 [HOME=1]=0)`.
 */
export function extractCompoundArraySubscripts(rawRhs: string): string[] {
  const cleaned = rawRhs.replace(/\\\r?\n/g, '').trim();
  if (!cleaned.startsWith('(') || !cleaned.endsWith(')')) return [];
  const inner = cleaned.slice(1, -1);
  const out: string[] = [];
  const memo = pinParenMemo(inner);
  try {
    let i = 0;
    const scanElementTail = (start: number): number => {
      let idx = start;
      while (idx < inner.length) {
        const ch = inner[idx]!;
        if (/[ \t\r\n]/.test(ch)) break;
        if (ch === '\\' && idx + 1 < inner.length) { idx += 2; continue; }
        if (ch === '$' && inner[idx + 1] === "'") {
          const c = findAnsiCQuoteClose(inner, idx + 2);
          idx = c >= 0 ? c + 1 : inner.length;
          continue;
        }
        if (ch === "'") {
          const c = inner.indexOf("'", idx + 1);
          idx = c >= 0 ? c + 1 : inner.length;
          continue;
        }
        if (ch === '"') {
          idx += 1;
          while (idx < inner.length && inner[idx] !== '"') {
            if (inner[idx] === '\\' && idx + 1 < inner.length) idx += 2;
            else if (inner[idx] === '$' && inner[idx + 1] === '(') {
              const c = findDollarParenClose(inner, idx + 1);
              idx = c >= 0 ? c + 1 : inner.length;
            } else if (inner[idx] === '$' && inner[idx + 1] === '{') {
              const c = findParamExpansionClose(inner, idx + 1, true);
              idx = c >= 0 ? c + 1 : inner.length;
            } else if (inner[idx] === '`') {
              const c = findBacktickClose(inner, idx + 1);
              idx = c >= 0 ? c + 1 : inner.length;
            } else {
              idx += 1;
            }
          }
          if (idx < inner.length) idx += 1;
          continue;
        }
        if (ch === '$' && inner[idx + 1] === '(') {
          const c = findDollarParenClose(inner, idx + 1);
          idx = c >= 0 ? c + 1 : inner.length;
          continue;
        }
        if (ch === '$' && inner[idx + 1] === '{') {
          const c = findParamExpansionClose(inner, idx + 1);
          idx = c >= 0 ? c + 1 : inner.length;
          continue;
        }
        if (ch === '`') {
          const c = findBacktickClose(inner, idx + 1);
          idx = c >= 0 ? c + 1 : inner.length;
          continue;
        }
        idx += 1;
      }
      return idx;
    };
    while (i < inner.length) {
      while (i < inner.length && /[ \t\r\n]/.test(inner[i]!)) i += 1;
      if (i >= inner.length) break;
      if (inner[i] === '#') {
        const nl = inner.indexOf('\n', i);
        if (nl < 0) break;
        i = nl + 1;
        continue;
      }
      const elemStart = i;
      if (inner[elemStart] === '[') {
        // Use the balanced bash subscript matcher so whitespace inside `[...]` never splits the element!
        const subClose = findArrayAssignmentSubscriptClose(inner, elemStart);
        if (subClose > elemStart) {
          const rawSub = inner.slice(elemStart + 1, subClose);
          const unquotedSub = decodeShellWordValue(rawSub);
          if (unquotedSub.length > 0) {
            out.push(unquotedSub);
          }
          let afterClose = subClose + 1;
          if (inner[afterClose] === '+' && inner[afterClose + 1] === '=') afterClose += 2;
          else if (inner[afterClose] === '=') afterClose += 1;
          i = scanElementTail(afterClose);
          continue;
        }
      }
      i = scanElementTail(elemStart);
    }
    return out;
  } finally {
    unpinParenMemo(memo);
  }
}

/**
 * Extract variable names subject to Bash 4.4+ prompt transformation (`${var@P}`, `${a[0]@P}`, `${!ref@P}`),
 * which evaluates the expanded value as a PS1 prompt string and executes embedded `$(...)` / backticks.
 */
export function extractPromptTransformVars(
  raw: string,
  heredocMode = false,
  inDoubleQuotes = false,
  depth = 0,
): string[] {
  if (depth > 16) return [];
  const out: string[] = [];
  let source = raw;
  if (heredocMode) {
    let normalized = '';
    for (let k = 0; k < raw.length; ) {
      if (raw[k] === '\\' && raw[k + 1] === '\\') {
        normalized += '\\\\';
        k += 2;
        continue;
      }
      const cont = lineContinuationLength(raw, k);
      if (cont > 0) {
        k += cont;
        continue;
      }
      normalized += raw[k]!;
      k += 1;
    }
    source = normalized;
  }
  const inspectParamBody = (body: string, dq: boolean): void => {
    let p = 0;
    const isIndirect = body[p] === '!';
    if (isIndirect) p += 1;
    let varName = '';
    if (p < body.length && /[A-Za-z_]/.test(body[p]!)) {
      const start = p;
      p += 1;
      while (p < body.length && /[A-Za-z0-9_]/.test(body[p]!)) p += 1;
      varName = body.slice(start, p);
    } else if (p < body.length && /[0-9]/.test(body[p]!)) {
      const start = p;
      p += 1;
      while (p < body.length && /[0-9]/.test(body[p]!)) p += 1;
      varName = body.slice(start, p);
    } else if (p < body.length && /[@*?#$!-]/.test(body[p]!)) {
      varName = body[p]!;
      p += 1;
    }
    if (varName) {
      if (body[p] === '[') {
        const close = findBalancedBracketSubscriptClose(body, p);
        p = close >= 0 ? close + 1 : body.length;
      }
      if (body.slice(p) === '@P') {
        out.push(isIndirect ? `!${varName}` : varName);
      }
    }
    // Recurse into the parameter body for nested `${y:-${x@P}}`
    if (p < body.length) {
      out.push(...extractPromptTransformVars(body.slice(p), false, dq, depth + 1));
    }
  };
  let i = 0;
  while (i < source.length) {
    if (!heredocMode) {
      const cont = lineContinuationLength(source, i);
      if (cont > 0) { i += cont; continue; }
    }
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < source.length) {
      if (heredocMode) {
        const next = source[i + 1]!;
        if (next === '$' || next === '`' || next === '\\' || next === '\n') {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(source, i + 1);
      const nextCh = source[afterDollar];
      if (nextCh === '$') { i = afterDollar + 1; continue; }
      if (!heredocMode && !inDoubleQuotes && nextCh === "'") {
        const c = findAnsiCQuoteClose(source, afterDollar + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (nextCh === '{') {
        const isNoFork = isNoForkCmdSubStart(source, afterDollar);
        const close = findParamExpansionClose(source, afterDollar, heredocMode || inDoubleQuotes);
        if (close >= 0) {
          if (!isNoFork) {
            inspectParamBody(source.slice(afterDollar + 1, close), heredocMode || inDoubleQuotes);
          }
          i = close + 1;
          continue;
        }
      }
    }
    if (!heredocMode && !inDoubleQuotes) {
      if (ch === "'") {
        const c = source.indexOf("'", i + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < source.length && source[i] !== '"') {
          const dcont = lineContinuationLength(source, i);
          if (dcont > 0) { i += dcont; continue; }
          const dch = source[i]!;
          if (dch === '\\' && i + 1 < source.length) { i += 2; continue; }
          if (dch === '$') {
            const afterDollar = skipLineContinuations(source, i + 1);
            const nextCh = source[afterDollar];
            if (nextCh === '$') { i = afterDollar + 1; continue; }
            if (nextCh === '{') {
              const isNoFork = isNoForkCmdSubStart(source, afterDollar);
              const close = findParamExpansionClose(source, afterDollar, true);
              if (close >= 0) {
                if (!isNoFork) {
                  inspectParamBody(source.slice(afterDollar + 1, close), true);
                }
                i = close + 1;
                continue;
              }
            }
          }
          i += 1;
        }
        if (i < source.length) i += 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * Extract indirect parameter expansion targets (`${!x}`, `${!x:-default}`, `${!a[0]}`, `${!x@Q}`),
 * excluding prefix variable listing (`${!prefix*}` / `${!prefix@}`) and array key listing
 * (`${!array[@]}` / `${!array[*]}`). Bash dereferences the target value and evaluates any `[...]`
 * array subscript inside it in arithmetic context.
 */
export function extractIndirectParamTargets(
  raw: string,
  heredocMode = false,
  inDoubleQuotes = false,
  depth = 0,
): string[] {
  if (depth > 16) return [];
  const out: string[] = [];
  let source = raw;
  if (heredocMode) {
    let normalized = '';
    for (let k = 0; k < raw.length; ) {
      if (raw[k] === '\\' && raw[k + 1] === '\\') {
        normalized += '\\\\';
        k += 2;
        continue;
      }
      const cont = lineContinuationLength(raw, k);
      if (cont > 0) {
        k += cont;
        continue;
      }
      normalized += raw[k]!;
      k += 1;
    }
    source = normalized;
  }
  const inspectParamBody = (body: string, dq: boolean): void => {
    let p = 0;
    const isIndirect = body[p] === '!';
    if (isIndirect) {
      p += 1;
      let varName = '';
      if (p < body.length && /[A-Za-z_]/.test(body[p]!)) {
        const start = p;
        p += 1;
        while (p < body.length && /[A-Za-z0-9_]/.test(body[p]!)) p += 1;
        varName = body.slice(start, p);
      } else if (p < body.length && /[0-9]/.test(body[p]!)) {
        const start = p;
        p += 1;
        while (p < body.length && /[0-9]/.test(body[p]!)) p += 1;
        varName = body.slice(start, p);
      } else if (p < body.length && /[@*?#$!-]/.test(body[p]!)) {
        varName = body[p]!;
        p += 1;
      }
      if (varName) {
        let isArrayKeys = false;
        if (body[p] === '[') {
          const close = findBalancedBracketSubscriptClose(body, p);
          const sub = close >= 0 ? body.slice(p + 1, close) : body.slice(p + 1);
          p = close >= 0 ? close + 1 : body.length;
          if ((sub === '@' || sub === '*') && p === body.length) {
            isArrayKeys = true;
          }
        }
        const remainder = body.slice(p);
        const isPrefixListing = (remainder === '*' || remainder === '@') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(varName);
        if (!isArrayKeys && !isPrefixListing) {
          out.push(varName);
        }
      }
    }
    if (p < body.length) {
      out.push(...extractIndirectParamTargets(body.slice(p), false, dq, depth + 1));
    }
  };
  let i = 0;
  while (i < source.length) {
    if (!heredocMode) {
      const cont = lineContinuationLength(source, i);
      if (cont > 0) { i += cont; continue; }
    }
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < source.length) {
      if (heredocMode) {
        const next = source[i + 1]!;
        if (next === '$' || next === '`' || next === '\\' || next === '\n') {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(source, i + 1);
      const nextCh = source[afterDollar];
      if (nextCh === '$') { i = afterDollar + 1; continue; }
      if (!heredocMode && !inDoubleQuotes && nextCh === "'") {
        const c = findAnsiCQuoteClose(source, afterDollar + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (nextCh === '{') {
        const isNoFork = isNoForkCmdSubStart(source, afterDollar);
        const close = findParamExpansionClose(source, afterDollar, heredocMode || inDoubleQuotes);
        if (close >= 0) {
          if (!isNoFork) {
            inspectParamBody(source.slice(afterDollar + 1, close), heredocMode || inDoubleQuotes);
          }
          i = close + 1;
          continue;
        }
      }
    }
    if (!heredocMode && !inDoubleQuotes) {
      if (ch === "'") {
        const c = source.indexOf("'", i + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < source.length && source[i] !== '"') {
          const dcont = lineContinuationLength(source, i);
          if (dcont > 0) { i += dcont; continue; }
          const dch = source[i]!;
          if (dch === '\\' && i + 1 < source.length) { i += 2; continue; }
          if (dch === '$') {
            const afterDollar = skipLineContinuations(source, i + 1);
            const nextCh = source[afterDollar];
            if (nextCh === '$') { i = afterDollar + 1; continue; }
            if (nextCh === '{') {
              const isNoFork = isNoForkCmdSubStart(source, afterDollar);
              const close = findParamExpansionClose(source, afterDollar, true);
              if (close >= 0) {
                if (!isNoFork) {
                  inspectParamBody(source.slice(afterDollar + 1, close), true);
                }
                i = close + 1;
                continue;
              }
            }
          }
          i += 1;
        }
        if (i < source.length) i += 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}
