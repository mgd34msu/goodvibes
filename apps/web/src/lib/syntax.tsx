import type { ReactNode } from 'react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import { firstChars } from '@goodvibes/contracts';
import { safeCopyText } from './copy-text.ts';
import {
  highlightCodeLines,
  highlightCodeLinesAsync,
  normalizeLanguage,
  type HighlightLinesResult,
  type HighlightToken,
} from './highlight.ts';
import { LateParts, type LatePart } from './virtualized-content.tsx';

const STREAMING_HIGHLIGHT_IDLE_MS = 120;
/** How high a line of code is, unless it goes on in the next one. */
export const CODE_LINE_PX = 13 * 1.55;
/** Code with more than this is drawn part by part. */
const WHOLE_LINES = 1_000;
const WHOLE_CHARS = 30_000;
const PART_LINES = 100;
const PART_CHARS = 10_000;

interface CodeRow {
  /** None where a line goes on that is too long for one row. */
  readonly number: number | undefined;
  readonly tokens: readonly HighlightToken[];
}

const lengthOf = (tokens: readonly HighlightToken[]): number => tokens.reduce((chars, { text }) => chars + text.length, 0);

function codeRow({ number, tokens }: CodeRow, key: number, hasNumbers: boolean): ReactNode {
  return (
    <div key={key} className="gv-code-line">
      {hasNumbers && <span className="gv-code-ln">{number}</span>}
      <span className="gv-code-content">
        {tokens.length === 0 ? ' ' : tokens.map(({ className, text }, i) => <span key={i} className={className}>{text}</span>)}
      </span>
    </div>
  );
}

const CodeRows = memo(function CodeRows({ rows, hasNumbers }: { readonly rows: readonly CodeRow[]; readonly hasNumbers: boolean }) {
  return rows.map((row, i) => codeRow(row, i, hasNumbers));
});

/** The rows of long code in parts. A line of many thousand characters without colors goes on in the next row. */
function codeParts(lines: HighlightLinesResult['lines'], isWrapped: boolean): readonly LatePart[] {
  const parts: LatePart[] = [];
  let rows: CodeRow[] = [];
  let chars = 0;
  let from = 0;
  const endPart = (): void => {
    if (rows.length === 0) return;
    const own = rows;
    const high = isWrapped ? own.reduce((sum, { tokens }) => sum + Math.max(1, Math.ceil(lengthOf(tokens) / 80)), 0) : own.length;
    parts.push({
      key: from,
      text: own.map(({ tokens }) => tokens.map(({ text }) => text).join('')).join('\n'),
      height: high * CODE_LINE_PX,
      goesOn: true,
      content: <CodeRows rows={own} hasNumbers={lines.length > 3} />,
    });
    from += own.length;
    rows = [];
    chars = 0;
  };
  const addRow = (row: CodeRow, length: number): void => {
    if (rows.length === PART_LINES || (rows.length > 0 && chars + length > PART_CHARS)) endPart();
    rows.push(row);
    chars += length;
  };
  lines.forEach((tokens, i) => {
    const plain = tokens.length === 1 && !tokens[0]!.className ? tokens[0]!.text : '';
    if (plain.length <= PART_CHARS) {
      addRow({ number: i + 1, tokens }, lengthOf(tokens));
      return;
    }
    for (let at = 0; at < plain.length;) {
      const text = firstChars(plain.slice(at, at + PART_CHARS), PART_CHARS - 1);
      addRow({ number: at === 0 ? i + 1 : undefined, tokens: [{ text }] }, text.length);
      at += text.length;
    }
  });
  endPart();
  return parts;
}

export const HighlightedCodeBlock = memo(function HighlightedCodeBlock(props: {
  readonly code: string;
  readonly language?: string | undefined;
  readonly autoDetect?: boolean | undefined;
  readonly deferHighlight?: boolean | undefined;
}): ReactNode {
  const { code, language, autoDetect, deferHighlight } = props;
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [asyncResult, setAsyncResult] = useState<{
    readonly key: string;
    readonly value: HighlightLinesResult;
  } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const cacheKey = `${language ?? ''}\0${autoDetect ? '1' : '0'}\0${code}`;

  // When actively streaming inside an open fence, render plain text synchronously without
  // re-running hljs on every token; highlight once the fence closes or after 120ms idle.
  const syncResult = useMemo<HighlightLinesResult>(() => {
    if (deferHighlight) {
      const normalized = normalizeLanguage(language);
      const trimmed = code.replace(/\n$/, '');
      return {
        language: normalized,
        lines: trimmed ? trimmed.split('\n').map((line) => (line ? [{ text: line }] : [])) : [[]],
        pending: true,
      };
    }
    return highlightCodeLines(code, language, { autoDetect });
  }, [code, language, autoDetect, deferHighlight]);

  const highlighted = asyncResult && asyncResult.key === cacheKey ? asyncResult.value : syncResult;
  const late = useMemo(
    () => (code.length > WHOLE_CHARS || highlighted.lines.length > WHOLE_LINES ? codeParts(highlighted.lines, wrap) : undefined),
    [code, highlighted.lines, wrap],
  );

  useEffect(() => {
    const needsAsync = Boolean(deferHighlight || syncResult.pending);
    if (!needsAsync) return undefined;

    let cancelled = false;
    const run = (): void => {
      void highlightCodeLinesAsync(code, language, { autoDetect }).then((res) => {
        if (!cancelled) {
          setAsyncResult({ key: cacheKey, value: res });
        }
      });
    };

    if (deferHighlight) {
      const timer = setTimeout(run, STREAMING_HIGHLIGHT_IDLE_MS);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }

    run();
    return () => {
      cancelled = true;
    };
  }, [cacheKey, code, language, autoDetect, deferHighlight, syncResult.pending]);

  const displayLang = (language ?? '').trim().toLowerCase().replace(/^language-/, '') || highlighted.language;

  const handleCopy = async (): Promise<void> => {
    const ok = await safeCopyText(code);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1800);
  };

  return (
    <div className="gv-codeblock">
      <div className="gv-codeblock-head">
        <span className="gv-codeblock-lang">{displayLang || 'text'}</span>
        <div className="gv-codeblock-actions">
          <button
            type="button"
            className={`gv-icon-btn ${wrap ? 'active' : ''}`}
            title="Toggle line wrap"
            aria-pressed={wrap}
            onClick={() => setWrap((w) => !w)}
          >
            <WrapText size={13} />
          </button>
          <button
            type="button"
            className="gv-icon-btn"
            title="Copy code"
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>
      <pre className={`gv-codeblock-pre ${wrap ? 'wrap' : ''}`}>
        <code className={`hljs language-${highlighted.language}`}>
          {late ? <LateParts parts={late} isGrowing={deferHighlight} />
            : highlighted.lines.map((tokens, i) => codeRow({ number: i + 1, tokens }, i, highlighted.lines.length > 3))}
        </code>
      </pre>
    </div>
  );
});
