/**
 * Semantic diff summary extractor classifying symbol additions, removals, and signature
 * modifications plus static import changes for Work Tree diff beads and the Changes modal,
 * lifted from `main@0793f5bee:terminal-shell/src/semantic-diff-core.ts`.
 */

export type SemanticChangeKind = 'added' | 'removed' | 'modified';

export interface SemanticSymbolChange {
  readonly name: string;
  readonly kind: string;
  readonly change: SemanticChangeKind;
}

export interface SemanticImportChange {
  readonly specifier: string;
  readonly change: 'added' | 'removed';
}

export interface SemanticDiffSummary {
  readonly symbols: readonly SemanticSymbolChange[];
  readonly imports: readonly SemanticImportChange[];
  readonly totalChanges: number;
}

interface ExtractedSymbol {
  readonly key: string;
  readonly kind: string;
  readonly signature: string;
}

const SYMBOL_PATTERNS: ReadonlyArray<{ readonly kind: string; readonly re: RegExp }> = [
  { kind: 'function', re: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)(?:\s*:\s*[^{]+)?/ },
  { kind: 'class', re: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+[^{]+)?/ },
  { kind: 'interface', re: /^(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+[^{]+)?/ },
  { kind: 'type', re: /^(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/ },
  { kind: 'const', re: /^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/ },
  { kind: 'def', re: /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)/ },
  { kind: 'fn', re: /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/ },
];

function extractSymbols(source: string): Map<string, ExtractedSymbol> {
  const out = new Map<string, ExtractedSymbol>();
  for (const rawLine of source.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    for (const { kind, re } of SYMBOL_PATTERNS) {
      const m = re.exec(trimmed);
      if (m) {
        const key = m[1]!;
        out.set(key, { key, kind, signature: trimmed.replace(/\s+/g, ' ') });
        break;
      }
    }
  }
  return out;
}

function extractImports(source: string): Set<string> {
  const out = new Set<string>();
  const re = /^\s*(?:import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|from\s+([A-Za-z0-9_.]+)\s+import\b|import\s+([A-Za-z0-9_.]+))/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec) out.add(spec);
  }
  return out;
}

export function computeSemanticDiff(beforeSource: string, afterSource: string): SemanticDiffSummary {
  const beforeSyms = extractSymbols(beforeSource);
  const afterSyms = extractSymbols(afterSource);
  const symbols: SemanticSymbolChange[] = [];

  for (const [key, sym] of afterSyms.entries()) {
    const prev = beforeSyms.get(key);
    if (!prev) {
      symbols.push({ name: key, kind: sym.kind, change: 'added' });
    } else if (prev.signature !== sym.signature || prev.kind !== sym.kind) {
      symbols.push({ name: key, kind: sym.kind, change: 'modified' });
    }
  }
  for (const [key, sym] of beforeSyms.entries()) {
    if (!afterSyms.has(key)) {
      symbols.push({ name: key, kind: sym.kind, change: 'removed' });
    }
  }

  const beforeImps = extractImports(beforeSource);
  const afterImps = extractImports(afterSource);
  const imports: SemanticImportChange[] = [];
  for (const spec of afterImps) {
    if (!beforeImps.has(spec)) imports.push({ specifier: spec, change: 'added' });
  }
  for (const spec of beforeImps) {
    if (!afterImps.has(spec)) imports.push({ specifier: spec, change: 'removed' });
  }

  return {
    symbols,
    imports,
    totalChanges: symbols.length + imports.length,
  };
}

export function formatSemanticDiffChip(diff: SemanticDiffSummary): string {
  if (diff.totalChanges === 0) return '';
  const parts: string[] = [];
  for (const s of diff.symbols.slice(0, 6)) {
    const prefix = s.change === 'added' ? '+' : s.change === 'removed' ? '-' : '~';
    parts.push(`${prefix}${s.kind} ${s.name}`);
  }
  if (diff.symbols.length > 6) parts.push(`+${diff.symbols.length - 6} symbols`);
  if (diff.imports.length > 0) parts.push(`${diff.imports.length} import${diff.imports.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
