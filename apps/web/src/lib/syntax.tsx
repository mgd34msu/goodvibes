import type { ReactNode } from 'react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import { safeCopyText } from './copy-text.ts';
import {
  highlightCodeLines,
  highlightCodeLinesAsync,
  normalizeLanguage,
  type HighlightLinesResult,
} from './highlight.ts';

const STREAMING_HIGHLIGHT_IDLE_MS = 120;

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
          {highlighted.lines.map((tokens, lineIdx) => (
            <div key={lineIdx} className="gv-code-line">
              {highlighted.lines.length > 3 && <span className="gv-code-ln">{lineIdx + 1}</span>}
              <span className="gv-code-content">
                {tokens.length === 0 ? ' ' : tokens.map((tok, tokIdx) =>
                  tok.className ? (
                    <span key={tokIdx} className={tok.className}>{tok.text}</span>
                  ) : (
                    <span key={tokIdx}>{tok.text}</span>
                  ),
                )}
              </span>
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
});
