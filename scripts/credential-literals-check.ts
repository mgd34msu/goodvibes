import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git', '.goodvibes']);
const SCAN_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|rs|md|json|sh|toml|yml|yaml|css|env|txt|pem|key)$/;

const CREDENTIAL_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: 'OpenAI live API key', re: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: 'Anthropic live API key', re: /\bsk-ant-api\d{2}-[A-Za-z0-9_-]{24,}\b/ },
  { name: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{36,}\b/ },
  { name: 'AWS Access Key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'Private Key PEM block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]{40,}-----END/ },
  { name: 'Slack Bot/User token', re: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{20,}\b/ },
  { name: 'Slack incoming webhook URL', re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/ },
  { name: 'Telegram Bot token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/ },
  { name: 'Discord Bot token', re: /\b[MN][A-Za-z0-9]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'Stripe live key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,}\b/ },
  { name: 'SendGrid API key', re: /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,}\b/ },
  { name: 'JSON Web Token (JWT)', re: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\b/ },
  { name: 'URL embedded credentials', re: /https?:\/\/[A-Za-z0-9._-]+:[^/\s@"'`]{8,}@(?!localhost\b|127\.0\.0\.1\b|example\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
];

const CARD_CANDIDATE_RE = /\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6011)[ -]\d{4}[ -]\d{4}[ -]\d{3,4}\b/g;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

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
  const cardMatches = text.match(CARD_CANDIDATE_RE);
  if (cardMatches) {
    for (const candidate of cardMatches) {
      const digits = candidate.replace(/\D/g, '');
      if (digits.length >= 15 && digits.length <= 16 && passesLuhn(digits)) {
        console.error(`CREDENTIAL LITERAL ${relative(process.cwd(), file)}: matched Luhn-valid payment card literal`);
        hits += 1;
      }
    }
  }
}

if (hits > 0) {
  console.error(`credential-literals:check FAILED (${hits} hit(s)).`);
  process.exit(1);
}
console.log(`credential-literals:check OK (${files.length} files scanned across 16 detectors, 0 credential literals).`);
