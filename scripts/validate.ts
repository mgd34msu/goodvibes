interface GateStep {
  readonly name: string;
  readonly cmd: readonly string[];
  readonly cwd?: string | undefined;
}

const isWindowsSmoke = process.argv.includes('--windows-smoke');

const TEST_CMD: readonly string[] = isWindowsSmoke
  ? [
      'bun',
      'scripts/test.ts',
      'packages/sandbox/src/loopback-peer.test.ts',
      'packages/sandbox/src/public-suffix.test.ts',
      'packages/sandbox/src/safe-regex.test.ts',
      'packages/contracts/src/execution-schemas.test.ts',
      'packages/contracts/src/handoff-and-rooms.test.ts',
      'packages/contracts/src/module-abi.test.ts',
      'packages/redaction/src/index.test.ts',
      'packages/redaction/src/stream-scrubber.test.ts',
      'packages/secrets/src/index.test.ts',
      'packages/relay-protocol/src/index.test.ts',
      'packages/relay-protocol/src/tunnel-frame-bounds.test.ts',
    ]
  : ['bun', 'scripts/test.ts'];

const STEPS: readonly GateStep[] = [
  { name: 'any:check', cmd: ['bun', 'scripts/no-any.ts'] },
  { name: 'architecture:check', cmd: ['bun', 'scripts/architecture-check.ts'] },
  { name: 'commands:check', cmd: ['bun', 'scripts/commands-check.ts'] },
  { name: 'credential-literals:check', cmd: ['bun', 'scripts/credential-literals-check.ts'] },
  { name: 'credential-scope:check', cmd: ['bun', 'scripts/credential-scope-check.ts'] },
  { name: 'contracts:check', cmd: ['bun', 'scripts/contracts-check.ts'] },
  { name: 'ddl:check', cmd: ['bun', 'scripts/ddl-check.ts'] },
  { name: 'file-size:check', cmd: ['bun', 'scripts/file-size-check.ts'] },
  { name: 'module-abi:check', cmd: ['bun', 'scripts/module-abi-check.ts'] },
  { name: 'rpc-auth:check', cmd: ['bun', 'scripts/rpc-auth-check.ts'] },
  { name: 'rpc-surface:check', cmd: ['bun', 'scripts/rpc-surface-check.ts'] },
  { name: 'shortcuts:check', cmd: ['bun', 'scripts/shortcuts-check.ts'] },
  { name: 'llms:check', cmd: ['bun', 'scripts/generate-llms-full.ts', '--check'] },
  { name: 'typecheck', cmd: ['bun', 'run', 'typecheck'] },
  { name: 'test', cmd: TEST_CMD },
  { name: 'build:web', cmd: ['bun', 'run', 'build:web'] },
  { name: 'web:bundle-budget', cmd: ['bun', 'scripts/web-bundle-budget.ts'] },
  { name: 'desktop:bundle-check', cmd: ['bun', 'scripts/desktop-bundle-check.ts'] },
  { name: 'desktop:cargo-test', cmd: ['cargo', 'test'], cwd: 'apps/desktop/src-tauri' },
  { name: 'desktop:cargo-clippy', cmd: ['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings'], cwd: 'apps/desktop/src-tauri' },
];

for (const step of STEPS) {
  console.log(`\n==> [${step.name}] ${step.cmd.join(' ')}`);
  const proc = Bun.spawn([...step.cmd], {
    cwd: step.cwd ?? process.cwd(),
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`\nvalidate FAILED at step "${step.name}" (exit ${code}).`);
    process.exit(code);
  }
}

console.log(`\nvalidate OK (${STEPS.length}/${STEPS.length} gates passed).`);
