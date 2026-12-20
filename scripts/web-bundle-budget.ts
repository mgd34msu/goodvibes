import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const KB = 1024;

const BUDGETS = {
  entryJsRawBytes: 220 * KB,
  entryJsGzipBytes: 70 * KB,
  eagerJsRawBytes: 550 * KB,
  eagerJsGzipBytes: 180 * KB,
  mainCssRawBytes: 65 * KB,
  legacyWoffFiles: 0,
  woff2RawBytes: 200 * KB,
} as const;

interface FileSizes {
  readonly relPath: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

interface BudgetRow {
  readonly metric: string;
  readonly actualLabel: string;
  readonly budgetLabel: string;
  readonly ok: boolean;
  readonly overageLabel: string;
}

function formatKb(bytes: number): string {
  return `${(bytes / KB).toFixed(1)} KB`;
}

function collectFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  return out.sort();
}

function measureFile(absPath: string, distRoot: string): FileSizes {
  const buf = readFileSync(absPath);
  const gzipped = Bun.gzipSync(buf);
  return {
    relPath: relative(distRoot, absPath).replace(/\\/g, '/'),
    rawBytes: buf.byteLength,
    gzipBytes: gzipped.byteLength,
  };
}

function readTagAttr(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`]+))', 'i');
  const m = re.exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
}

function extractEagerJsRefs(indexHtml: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();

  for (const match of indexHtml.matchAll(/<script\b[^>]*>/gi)) {
    const src = readTagAttr(match[0], 'src');
    if (src && !/^(?:https?:|data:|\/\/)/i.test(src)) {
      const clean = src.split(/[?#]/)[0] ?? '';
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        refs.push(clean);
      }
    }
  }

  for (const match of indexHtml.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = (readTagAttr(tag, 'rel') ?? '').toLowerCase();
    const relTokens = rel.split(/\s+/).filter(Boolean);
    if (!relTokens.includes('modulepreload')) continue;
    const href = readTagAttr(tag, 'href');
    if (href && !/^(?:https?:|data:|\/\/)/i.test(href)) {
      const clean = href.split(/[?#]/)[0] ?? '';
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        refs.push(clean);
      }
    }
  }

  return refs;
}

function resolveDistAsset(distRoot: string, ref: string): string {
  const trimmed = ref.replace(/^\/+/, '');
  const resolved = resolve(distRoot, trimmed);
  const normalizedRoot = `${resolve(distRoot)}${sep}`;
  if (resolved !== resolve(distRoot) && !resolved.startsWith(normalizedRoot)) {
    throw new Error(`Referenced asset "${ref}" escapes ${distRoot}`);
  }
  return resolved;
}

function makeByteRow(metric: string, actualBytes: number, budgetBytes: number): BudgetRow {
  const ok = actualBytes <= budgetBytes;
  const diff = actualBytes - budgetBytes;
  return {
    metric,
    actualLabel: `${formatKb(actualBytes)} (${actualBytes} B)`,
    budgetLabel: `<= ${formatKb(budgetBytes)}`,
    ok,
    overageLabel: ok ? '-' : `+${formatKb(diff)} (+${diff} B)`,
  };
}

function main(): void {
  const distRoot = resolve('apps/web/dist');
  const indexHtmlPath = join(distRoot, 'index.html');
  const assetsDir = join(distRoot, 'assets');

  if (!existsSync(indexHtmlPath) || !existsSync(assetsDir)) {
    console.error(
      `web-bundle-budget FAILED: missing built WebUI artifacts under ${distRoot}. Run \`bun run build:web\` first.`,
    );
    process.exit(1);
  }

  const indexHtml = readFileSync(indexHtmlPath, 'utf8');
  const assetEntries = readdirSync(assetsDir).sort();
  const allDistFiles = collectFiles(distRoot);

  const entryJsFiles = assetEntries
    .filter((name) => /^index-.*\.js$/.test(name))
    .map((name) => measureFile(join(assetsDir, name), distRoot));

  const mainCssFiles = assetEntries
    .filter((name) => /^index-.*\.css$/.test(name))
    .map((name) => measureFile(join(assetsDir, name), distRoot));

  const violations: string[] = [];

  if (entryJsFiles.length === 0) {
    violations.push('Missing entry chunk matching apps/web/dist/assets/index-*.js');
  }
  if (mainCssFiles.length === 0) {
    violations.push('Missing main stylesheet matching apps/web/dist/assets/index-*.css');
  }

  const entryJsRaw = entryJsFiles.reduce((sum, f) => sum + f.rawBytes, 0);
  const entryJsGzip = entryJsFiles.reduce((sum, f) => sum + f.gzipBytes, 0);
  const mainCssRaw = mainCssFiles.reduce((sum, f) => sum + f.rawBytes, 0);

  const eagerRefs = extractEagerJsRefs(indexHtml);
  let eagerJsRaw = 0;
  let eagerJsGzip = 0;
  for (const ref of eagerRefs) {
    const abs = resolveDistAsset(distRoot, ref);
    if (!existsSync(abs)) {
      violations.push(`Missing eager JS asset referenced by index.html: ${ref}`);
      continue;
    }
    const measured = measureFile(abs, distRoot);
    eagerJsRaw += measured.rawBytes;
    eagerJsGzip += measured.gzipBytes;
  }

  const legacyWoffFiles = allDistFiles.filter((f) => f.toLowerCase().endsWith('.woff'));
  const woff2Files = allDistFiles
    .filter((f) => f.toLowerCase().endsWith('.woff2'))
    .map((f) => measureFile(f, distRoot));
  const woff2Raw = woff2Files.reduce((sum, f) => sum + f.rawBytes, 0);

  const rows: BudgetRow[] = [
    makeByteRow('Entry chunk (index-*.js) raw', entryJsRaw, BUDGETS.entryJsRawBytes),
    makeByteRow('Entry chunk (index-*.js) gzip', entryJsGzip, BUDGETS.entryJsGzipBytes),
    makeByteRow(`Initial eager JS (${eagerRefs.length} files) raw`, eagerJsRaw, BUDGETS.eagerJsRawBytes),
    makeByteRow(`Initial eager JS (${eagerRefs.length} files) gzip`, eagerJsGzip, BUDGETS.eagerJsGzipBytes),
    makeByteRow('Main CSS (index-*.css) raw', mainCssRaw, BUDGETS.mainCssRawBytes),
    {
      metric: 'Legacy .woff font files',
      actualLabel: `${legacyWoffFiles.length} files`,
      budgetLabel: `=== ${BUDGETS.legacyWoffFiles}`,
      ok: legacyWoffFiles.length === BUDGETS.legacyWoffFiles,
      overageLabel:
        legacyWoffFiles.length === BUDGETS.legacyWoffFiles
          ? '-'
          : `+${legacyWoffFiles.length - BUDGETS.legacyWoffFiles} file(s)`,
    },
    makeByteRow(`Total .woff2 fonts (${woff2Files.length} files) raw`, woff2Raw, BUDGETS.woff2RawBytes),
  ];

  const col1 = Math.max(24, ...rows.map((r) => r.metric.length));
  const col2 = Math.max(12, ...rows.map((r) => r.actualLabel.length));
  const col3 = Math.max(10, ...rows.map((r) => r.budgetLabel.length));

  const header = `${'Metric'.padEnd(col1)}  ${'Actual'.padStart(col2)}  ${'Budget'.padStart(col3)}  Status`;
  const divider = `${'-'.repeat(col1)}  ${'-'.repeat(col2)}  ${'-'.repeat(col3)}  ------`;
  const lines = [header, divider];
  for (const row of rows) {
    const status = row.ok ? 'OK' : `FAIL (${row.overageLabel})`;
    lines.push(
      `${row.metric.padEnd(col1)}  ${row.actualLabel.padStart(col2)}  ${row.budgetLabel.padStart(col3)}  ${status}`,
    );
    if (!row.ok) {
      violations.push(`${row.metric}: actual ${row.actualLabel} exceeds budget ${row.budgetLabel} (${row.overageLabel})`);
    }
  }

  for (const line of lines) {
    console.log(line);
  }

  if (violations.length > 0) {
    console.error(`\nweb-bundle-budget FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log('\nweb-bundle-budget OK (all WebUI bundle and font budgets within limits).');
}

main();
