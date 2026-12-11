import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git', '.goodvibes']);
const SCAN_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|rs|md|json|sh|toml|yml|yaml|css|env|txt|pem|key)$/;
const CREDENTIAL_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: 'OpenAI live API key', re: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: 'Anthropic live API key', re: /\bsk-ant-api\d{2}-[A-Za-z0-9_-]{24,}\b/ },
  { name: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { name: 'AWS Access Key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'Private Key PEM block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]{40,}-----END/ },
  { name: 'Slack Bot/User token', re: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{20,}\b/ },
];

const SELF_PATH = resolve('scripts/credential-literals-check.ts');
const LOCK_PATH = resolve('bun.lock');

function collectTrackedFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      if (IGNORE_DIRS.has(e)) continue;
      const full = join(dir, e);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && SCAN_EXT_RE.test(e)) out.push(full);
    }
  };
  walk(root);
  return out;
}

const files = collectTrackedFiles(resolve('.')).filter((f) => f !== SELF_PATH && f !== LOCK_PATH);

let hits = 0;
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const rule of CREDENTIAL_PATTERNS) {
    if (rule.re.test(text)) {
      console.error(`CREDENTIAL LITERAL ${relative(process.cwd(), file)}: matched ${rule.name}`);
      hits += 1;
    }
  }
}

if (hits > 0) {
  console.error(`credential-literals:check FAILED (${hits} hit(s)).`);
  process.exit(1);
}
console.log(`credential-literals:check OK (${files.length} files scanned including tests & workflows, 0 credential literals).`);
