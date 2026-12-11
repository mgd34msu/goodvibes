import type { ReactNode } from 'react';
import { useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for',
  'from', 'func', 'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'mod',
  'mut', 'new', 'null', 'package', 'private', 'protected', 'pub', 'public', 'readonly', 'return',
  'self', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'try', 'type',
  'typeof', 'undefined', 'use', 'var', 'void', 'where', 'while', 'yield',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'ORDER', 'BY', 'LIMIT',
]);

type TokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'type' | 'diff-add' | 'diff-del';

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

function tokenizeLine(line: string, lang: string): Token[] {
  if (lang === 'diff') {
    if (line.startsWith('+') && !line.startsWith('+++')) return [{ kind: 'diff-add', text: line }];
    if (line.startsWith('-') && !line.startsWith('---')) return [{ kind: 'diff-del', text: line }];
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    // Line comments (`//` or `#` for sh/py/yaml/toml)
    if (
      (ch === '/' && line[i + 1] === '/')
      || (ch === '#' && ['sh', 'bash', 'zsh', 'py', 'python', 'yaml', 'yml', 'toml'].includes(lang))
    ) {
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }
    // Strings
    if (ch === '"' || ch === '\'' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') { j += 2; continue; }
        if (line[j] === quote) { j += 1; break; }
        j += 1;
      }
      tokens.push({ kind: 'string', text: line.slice(i, j) });
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxX._]/.test(line[j]!)) j += 1;
      tokens.push({ kind: 'number', text: line.slice(i, j) });
      i = j;
      continue;
    }
    // Identifiers / keywords / PascalCase types
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j += 1;
      const word = line.slice(i, j);
      if (KEYWORDS.has(word)) {
        tokens.push({ kind: 'keyword', text: word });
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        tokens.push({ kind: 'type', text: word });
      } else {
        tokens.push({ kind: 'plain', text: word });
      }
      i = j;
      continue;
    }
    // Plain punctuation/whitespace
    let j = i + 1;
    while (j < line.length && !/[A-Za-z0-9_$"'\`/#]/.test(line[j]!)) j += 1;
    tokens.push({ kind: 'plain', text: line.slice(i, j) });
    i = j;
  }
  return tokens;
}

export function HighlightedCodeBlock(props: {
  readonly code: string;
  readonly language?: string | undefined;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const lang = (props.language ?? '').toLowerCase().replace(/^language-/, '');
  const lines = props.code.replace(/\n$/, '').split('\n');

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors in restricted contexts
    }
  };

  return (
    <div className="gv-codeblock">
      <div className="gv-codeblock-head">
        <span className="gv-codeblock-lang">{lang || 'text'}</span>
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
        <code>
          {lines.map((line, lineIdx) => (
            <div key={lineIdx} className="gv-code-line">
              {lines.length > 3 && <span className="gv-code-ln">{lineIdx + 1}</span>}
              <span className="gv-code-content">
                {tokenizeLine(line, lang).map((tok, tokIdx) =>
                  tok.kind === 'plain' ? (
                    <span key={tokIdx}>{tok.text}</span>
                  ) : (
                    <span key={tokIdx} className={`gv-tok-${tok.kind}`}>{tok.text}</span>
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
