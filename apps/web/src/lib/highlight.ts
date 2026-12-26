import type { HLJSApi, LanguageFn } from 'highlight.js';
import { loadPart } from './lazy-part.ts';

const LANGUAGE_LOADERS: Readonly<Record<string, () => Promise<{ readonly default: LanguageFn }>>> = {
  typescript: () => import('highlight.js/lib/languages/typescript'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  json: () => import('highlight.js/lib/languages/json'),
  bash: () => import('highlight.js/lib/languages/bash'),
  shell: () => import('highlight.js/lib/languages/shell'),
  python: () => import('highlight.js/lib/languages/python'),
  rust: () => import('highlight.js/lib/languages/rust'),
  go: () => import('highlight.js/lib/languages/go'),
  sql: () => import('highlight.js/lib/languages/sql'),
  css: () => import('highlight.js/lib/languages/css'),
  xml: () => import('highlight.js/lib/languages/xml'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
  diff: () => import('highlight.js/lib/languages/diff'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  ini: () => import('highlight.js/lib/languages/ini'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  java: () => import('highlight.js/lib/languages/java'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  php: () => import('highlight.js/lib/languages/php'),
  swift: () => import('highlight.js/lib/languages/swift'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  plaintext: () => import('highlight.js/lib/languages/plaintext'),
};

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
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

export const REGISTERED_LANGUAGES: readonly string[] = Object.keys(LANGUAGE_LOADERS);

const REGISTERED_LANGUAGE_SET: ReadonlySet<string> = new Set(REGISTERED_LANGUAGES);

const AUTO_DETECT_CANDIDATES: readonly string[] = [
  'typescript',
  'javascript',
  'python',
  'rust',
  'go',
  'json',
  'bash',
  'sql',
  'css',
  'xml',
  'yaml',
  'diff',
];

let hljsCoreInstance: HLJSApi | null = null;
let hljsCorePromise: Promise<HLJSApi> | null = null;
const loadedLanguages = new Set<string>();
const inflightLanguages = new Map<string, Promise<boolean>>();

async function loadHljsCore(): Promise<HLJSApi> {
  if (hljsCoreInstance) return hljsCoreInstance;
  if (!hljsCorePromise) {
    hljsCorePromise = loadPart(() => import('highlight.js/lib/core')).then((mod) => {
      hljsCoreInstance = mod.default;
      return mod.default;
    });
  }
  return hljsCorePromise;
}

export interface HighlightToken {
  readonly className?: string | undefined;
  readonly text: string;
}

export interface HighlightLinesResult {
  readonly language: string;
  readonly lines: readonly (readonly HighlightToken[])[];
  readonly pending?: boolean | undefined;
}

export function normalizeLanguage(raw?: string | undefined): string {
  const cleaned = (raw ?? '').trim().toLowerCase().replace(/^language-/, '');
  if (!cleaned) return 'plaintext';
  const mapped = LANGUAGE_ALIASES[cleaned] ?? cleaned;
  return REGISTERED_LANGUAGE_SET.has(mapped) ? mapped : 'plaintext';
}

export function isHighlightLanguageLoaded(raw?: string | undefined): boolean {
  const normalized = normalizeLanguage(raw);
  if (normalized === 'plaintext') return true;
  return hljsCoreInstance !== null && loadedLanguages.has(normalized);
}

/**
 * Lazily loads `highlight.js/lib/core` and the grammar module for `rawLanguage` on demand,
 * deduplicating concurrent requests via an async cache.
 */
export async function loadHighlightLanguage(rawLanguage?: string | undefined): Promise<boolean> {
  const normalized = normalizeLanguage(rawLanguage);
  if (normalized === 'plaintext') return true;
  if (hljsCoreInstance !== null && loadedLanguages.has(normalized)) return true;
  const loader = LANGUAGE_LOADERS[normalized];
  if (!loader) return false;
  const inflight = inflightLanguages.get(normalized);
  if (inflight) return inflight;

  const task = Promise.all([loadHljsCore(), loadPart(loader)])
    .then(([hljs, langMod]) => {
      if (!hljs.getLanguage(normalized)) {
        hljs.registerLanguage(normalized, langMod.default);
      }
      loadedLanguages.add(normalized);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      inflightLanguages.delete(normalized);
    });

  inflightLanguages.set(normalized, task);
  return task;
}

function toPlainLines(trimmed: string): HighlightToken[][] {
  return trimmed.split('\n').map((line) => (line ? [{ text: line }] : []));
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

/**
 * Synchronous highlight fast-path using already-loaded grammars.
 * When a grammar has not been loaded yet, returns plain token lines with `pending: true`
 * so the caller can load the grammar asynchronously via `highlightCodeLinesAsync`.
 */
export function highlightCodeLines(
  code: string,
  rawLanguage?: string | undefined,
  options?: { readonly autoDetect?: boolean | undefined },
): HighlightLinesResult {
  const explicit = (rawLanguage ?? '').trim().replace(/^language-/i, '');
  const normalized = normalizeLanguage(rawLanguage);
  const trimmed = code.replace(/\n$/, '');
  if (!trimmed) {
    return { language: normalized, lines: [[]] };
  }
  if (trimmed.length > 120_000) {
    return { language: normalized, lines: toPlainLines(trimmed) };
  }
  if (!explicit && options?.autoDetect && trimmed.length <= 24_000) {
    const loadedForAuto = AUTO_DETECT_CANDIDATES.filter((l) => loadedLanguages.has(l));
    if (hljsCoreInstance && loadedForAuto.length > 0) {
      try {
        const detected = hljsCoreInstance.highlightAuto(trimmed, loadedForAuto);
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
    return {
      language: 'plaintext',
      lines: toPlainLines(trimmed),
      pending: !hljsCoreInstance || loadedForAuto.length < AUTO_DETECT_CANDIDATES.length,
    };
  }
  if (normalized === 'plaintext') {
    return { language: normalized, lines: toPlainLines(trimmed) };
  }
  if (!hljsCoreInstance || !loadedLanguages.has(normalized)) {
    return { language: normalized, lines: toPlainLines(trimmed), pending: true };
  }
  try {
    const result = hljsCoreInstance.highlight(trimmed, { language: normalized, ignoreIllegals: true });
    return {
      language: normalized,
      lines: parseHljsHtmlToLines(result.value),
    };
  } catch {
    return { language: normalized, lines: toPlainLines(trimmed) };
  }
}

/**
 * Async syntax highlighter that lazily fetches the required highlight.js grammar chunk(s)
 * on first use and caches them in memory for subsequent synchronous renders.
 */
export async function highlightCodeLinesAsync(
  code: string,
  rawLanguage?: string | undefined,
  options?: { readonly autoDetect?: boolean | undefined },
): Promise<HighlightLinesResult> {
  const explicit = (rawLanguage ?? '').trim().replace(/^language-/i, '');
  const normalized = normalizeLanguage(rawLanguage);
  const trimmed = code.replace(/\n$/, '');
  if (!trimmed) {
    return { language: normalized, lines: [[]] };
  }
  if (trimmed.length > 120_000) {
    return { language: normalized, lines: toPlainLines(trimmed) };
  }
  if (!explicit && options?.autoDetect && trimmed.length <= 24_000) {
    await Promise.all(AUTO_DETECT_CANDIDATES.map((lang) => loadHighlightLanguage(lang)));
    const result = highlightCodeLines(code, undefined, { autoDetect: true });
    return { language: result.language, lines: result.lines };
  }
  if (normalized === 'plaintext') {
    return { language: normalized, lines: toPlainLines(trimmed) };
  }
  await loadHighlightLanguage(normalized);
  const result = highlightCodeLines(code, normalized, { autoDetect: false });
  return { language: result.language, lines: result.lines };
}
