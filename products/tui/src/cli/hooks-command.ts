import { buildHooksValidation } from './hooks-report.ts';
import type { CliCommandOutput, CliCommandRuntime } from '@goodvibes/engine/terminal-shell';
import { stripAllAnsi } from '@goodvibes/engine/terminal-shell/ansi-sanitize';
import { cliCommandRefusal } from '@goodvibes/engine/terminal-shell/cli-output';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';

const UNTRUSTED_CLI_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeCliText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CLI_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// `goodvibes hooks validate`, validate the user's hooks.json against the
// hooks loader's REAL schema. The acceptance verdict comes from
// buildHooksValidation (src/cli/hooks-report.ts), which runs the platform's own
// HookDispatcher.loadFromFile and getHookPointContract, the same machinery
// `goodvibes doctor hooks` reuses. This command only reads and reports.
// ---------------------------------------------------------------------------

export async function handleHooksCommand(runtime: CliCommandRuntime): Promise<CliCommandOutput> {
  const usage = 'Usage: goodvibes hooks validate';
  const optionArgs = optionArgsOf(runtime.cli);
  const literalArgs = runtime.cli.literalArgs ?? [];
  if (optionArgs.length > 1 || literalArgs.length > 0) {
    return cliCommandRefusal(runtime.cli, 'usage', usage);
  }
  const [sub = 'validate'] = optionArgs;
  const json = runtime.cli.flags.outputFormat === 'json';
  if (sub !== 'validate') {
    return cliCommandRefusal(runtime.cli, 'usage', usage);
  }

  const report = buildHooksValidation(runtime.configManager);
  const { path } = report;

  if (!report.present) {
    const text = [
      'GoodVibes hooks validation',
      `  file: ${sanitizeCliText(path)}`,
      '  no hooks file present: nothing to validate.',
    ].join('\n');
    return { output: json ? JSON.stringify({ path, present: false, hooks: [], valid: true }, null, 2) : text, exitCode: 0 };
  }

  if (report.reason && report.checks.length === 0 && report.topLevelIssues.length === 0) {
    const text = ['GoodVibes hooks validation', `  file: ${sanitizeCliText(path)}`, `  FAIL: ${sanitizeCliText(report.reason)}`].join('\n');
    return { output: json ? JSON.stringify({ path, present: true, valid: false, reason: report.reason }, null, 2) : text, exitCode: 1 };
  }

  const { checks, topLevelIssues, chains, passCount, failCount, valid } = report;

  if (json) {
    return {
      output: JSON.stringify({
        path,
        present: true,
        valid,
        topLevelIssues,
        hooks: checks.map((c) => ({ pattern: c.pattern, index: c.index, name: c.name, ok: c.ok, reason: c.reason ?? null })),
        chains: { declared: chains.declared, accepted: chains.accepted },
      }, null, 2),
      exitCode: valid ? 0 : 1,
    };
  }

  const lines: string[] = [
    'GoodVibes hooks validation',
    `  file: ${sanitizeCliText(path)}`,
    `  hooks: ${checks.length} total, ${passCount} pass, ${checks.length - passCount} fail`,
  ];
  for (const issue of topLevelIssues) lines.push(`  FAIL: ${sanitizeCliText(issue)}`);
  for (const check of checks) {
    const label = `${sanitizeCliText(check.pattern)} #${check.index} ${sanitizeCliText(check.name)}`;
    if (check.ok) {
      const c = check.contract;
      const detail = c ? ` (contract: ${sanitizeCliText(c.authority)}/${sanitizeCliText(c.executionMode)})` : '';
      lines.push(`  PASS  ${label}${detail}`);
    } else {
      lines.push(`  FAIL  ${label}: ${sanitizeCliText(check.reason ?? '')}`);
    }
  }
  if (chains.declared > 0 || chains.accepted > 0) {
    lines.push(`  chains: ${chains.declared} declared, ${chains.accepted} accepted by the loader`);
  }
  lines.push(valid ? '  result: all hooks are valid.' : `  result: ${failCount} problem(s) found.`);

  return { output: lines.join('\n'), exitCode: valid ? 0 : 1 };
}
