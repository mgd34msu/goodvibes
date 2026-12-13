import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import graphql from 'highlight.js/lib/languages/graphql';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import php from 'highlight.js/lib/languages/php';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

let registered = false;

function ensureRegistered(): void {
  if (registered) return;
  registered = true;
  hljs.registerLanguage('typescript', typescript);
  hljs.registerLanguage('javascript', javascript);
  hljs.registerLanguage('json', json);
  hljs.registerLanguage('bash', bash);
  hljs.registerLanguage('shell', shell);
  hljs.registerLanguage('python', python);
  hljs.registerLanguage('rust', rust);
  hljs.registerLanguage('go', go);
  hljs.registerLanguage('sql', sql);
  hljs.registerLanguage('css', css);
  hljs.registerLanguage('xml', xml);
  hljs.registerLanguage('markdown', markdown);
  hljs.registerLanguage('yaml', yaml);
  hljs.registerLanguage('diff', diff);
  hljs.registerLanguage('dockerfile', dockerfile);
  hljs.registerLanguage('ini', ini);
  hljs.registerLanguage('c', c);
  hljs.registerLanguage('cpp', cpp);
  hljs.registerLanguage('java', java);
  hljs.registerLanguage('ruby', ruby);
  hljs.registerLanguage('php', php);
  hljs.registerLanguage('swift', swift);
  hljs.registerLanguage('kotlin', kotlin);
  hljs.registerLanguage('graphql', graphql);
  hljs.registerLanguage('plaintext', plaintext);
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsonc: 'json',
  sh: 'bash',
  zsh: 'bash',
  fish: 'bash',
  console: 'shell',
  py: 'python',
  rs: 'rust',
  golang: 'go',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  xhtml: 'xml',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  patch: 'diff',
  docker: 'dockerfile',
  toml: 'ini',
  env: 'ini',
  conf: 'ini',
  h: 'c',
  hpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  rb: 'ruby',
  kt: 'kotlin',
  gql: 'graphql',
  text: 'plaintext',
  txt: 'plaintext',
};

export const REGISTERED_LANGUAGES: readonly string[] = [
  'typescript', 'javascript', 'json', 'bash', 'shell', 'python', 'rust', 'go',
  'sql', 'css', 'xml', 'markdown', 'yaml', 'diff', 'dockerfile', 'ini',
  'c', 'cpp', 'java', 'ruby', 'php', 'swift', 'kotlin', 'graphql', 'plaintext',
];

export interface HighlightToken {
  readonly className?: string | undefined;
  readonly text: string;
}

export function normalizeLanguage(raw?: string | undefined): string {
  const cleaned = (raw ?? '').trim().toLowerCase().replace(/^language-/, '');
  if (!cleaned) return 'plaintext';
  const mapped = LANGUAGE_ALIASES[cleaned] ?? cleaned;
  ensureRegistered();
  return hljs.getLanguage(mapped) ? mapped : 'plaintext';
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Converts highlight.js safe span markup into per-line React-friendly token arrays.
 * Avoids `dangerouslySetInnerHTML` completely while preserving multiline spans.
 */
function parseHljsHtmlToLines(html: string): HighlightToken[][] {
  const lines: HighlightToken[][] = [[]];
  const classStack: string[] = [];

  const pushText = (rawText: string): void => {
    if (!rawText) return;
    const text = decodeHtmlEntities(rawText);
    const activeClass = classStack.length > 0 ? classStack.join(' ') : undefined;
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      const part = parts[i]!;
      if (part.length > 0) {
        const currentLine = lines[lines.length - 1]!;
        currentLine.push(activeClass ? { className: activeClass, text: part } : { text: part });
      }
    }
  };

  const tagRe = /<span\s+class="([^"]+)">|<\/span>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    if (match.index > lastIndex) {
      pushText(html.slice(lastIndex, match.index));
    }
    const openClass = match[1];
    if (openClass !== undefined) {
      // Allow only safe `hljs-*` class tokens
      const safeClasses = openClass
        .split(/\s+/)
        .filter((c) => /^[a-z0-9_-]+$/i.test(c))
        .join(' ');
      classStack.push(safeClasses);
    } else {
      classStack.pop();
    }
    lastIndex = tagRe.lastIndex;
  }
  if (lastIndex < html.length) {
    pushText(html.slice(lastIndex));
  }
  return lines;
}

const AUTO_DETECT_LANGUAGES = REGISTERED_LANGUAGES.filter((l) => l !== 'plaintext');

export function highlightCodeLines(
  code: string,
  rawLanguage?: string | undefined,
  options?: { readonly autoDetect?: boolean | undefined },
): {
  readonly language: string;
  readonly lines: readonly (readonly HighlightToken[])[];
} {
  ensureRegistered();
  const explicit = (rawLanguage ?? '').trim().replace(/^language-/i, '');
  const normalized = normalizeLanguage(rawLanguage);
  const trimmed = code.replace(/\n$/, '');
  if (!trimmed) {
    return { language: normalized, lines: [[]] };
  }
  if (trimmed.length > 120_000) {
    return {
      language: normalized,
      lines: trimmed.split('\n').map((line) => (line ? [{ text: line }] : [])),
    };
  }
  if (!explicit && options?.autoDetect && trimmed.length <= 24_000) {
    try {
      const detected = hljs.highlightAuto(trimmed, AUTO_DETECT_LANGUAGES);
      if (detected.language && detected.relevance >= 4) {
        return {
          language: detected.language,
          lines: parseHljsHtmlToLines(detected.value),
        };
      }
    } catch {
      // Fall back to plaintext
    }
  }
  if (normalized === 'plaintext') {
    return {
      language: normalized,
      lines: trimmed.split('\n').map((line) => (line ? [{ text: line }] : [])),
    };
  }
  try {
    const result = hljs.highlight(trimmed, { language: normalized, ignoreIllegals: true });
    return {
      language: normalized,
      lines: parseHljsHtmlToLines(result.value),
    };
  } catch {
    return {
      language: normalized,
      lines: trimmed.split('\n').map((line) => (line ? [{ text: line }] : [])),
    };
  }
}
