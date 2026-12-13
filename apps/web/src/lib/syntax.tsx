import type { ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import { highlightCodeLines } from './highlight.ts';

export function HighlightedCodeBlock(props: {
  readonly code: string;
  readonly language?: string | undefined;
  readonly autoDetect?: boolean | undefined;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const highlighted = useMemo(
    () => highlightCodeLines(props.code, props.language, { autoDetect: props.autoDetect }),
    [props.code, props.language, props.autoDetect],
  );

  const displayLang = (props.language ?? '').trim().toLowerCase().replace(/^language-/, '') || highlighted.language;

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // ignore clipboard errors in restricted contexts
    }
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
}
