import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createBuiltinSlashCommands } from '../apps/cli/src/commands.ts';
import { BUILTIN_PROVIDERS } from '../packages/driver-native/src/provider-catalog.ts';

const DOC_PARTS = [
  'README.md',
  'docs/README.md',
  'docs/installation.md',
  'docs/terminal-app.md',
  'docs/providers-and-models.md',
  'docs/autonomy-and-permissions.md',
  'docs/web-desktop-and-remote.md',
  'docs/modules-and-mcp.md',
  'docs/architecture.md',
  'docs/cli-flags.md',
  'docs/exit-codes.md',
  'docs/security.md',
  'docs/migration-v3.md',
];

function buildLlmsFull(): string {
  const sections: string[] = [
    '# GoodVibes v4 — Complete Reference Index',
    '',
    'Generated from repository docs and live registries (`bun run llms:generate`).',
    '',
  ];

  for (const rel of DOC_PARTS) {
    const abs = resolve(rel);
    if (existsSync(abs)) {
      sections.push(`<!-- source: ${rel} -->`, readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').trim(), '');
    }
  }

  const cmds = createBuiltinSlashCommands();
  sections.push(
    '## Built-In TUI Slash Commands',
    '',
    ...cmds.map((c) => `- \`${c.usage}\` — ${c.summary} (${c.category})`),
    '',
    `## Built-In Native Model Providers (${BUILTIN_PROVIDERS.length})`,
    '',
    ...BUILTIN_PROVIDERS.map((p) => `- \`${p.id}\` (${p.displayName}) — default: \`${p.defaultModels[0] ?? 'custom'}\` (env: \`${p.apiKeyEnv ?? 'none'}\`)`),
    '',
  );
  return sections.join('\n');
}

const outPath = resolve('docs/llms-full.txt');
const generated = buildLlmsFull();
const checkOnly = process.argv.includes('--check');

if (checkOnly) {
  const existing = existsSync(outPath) ? readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n') : '';
  if (existing !== generated) {
    console.error('llms:check FAILED: docs/llms-full.txt is out of date. Run `bun run llms:generate`.');
    process.exit(1);
  }
  console.log('llms:check OK (docs/llms-full.txt is up to date).');
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, generated, 'utf8');
  console.log(`Generated ${outPath} (${Buffer.byteLength(generated, 'utf8')} bytes).`);
}
