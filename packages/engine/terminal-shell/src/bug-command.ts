import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactDiagnosticText } from '@goodvibes/engine/platform/platform/utils';
import { defineCommand, type DescribedCommand } from './command-actions/index.js';
import type { ActionValues } from './command-actions/types.js';

export interface BugBundleDiagnosticPayload {
  readonly version: string;
  readonly product: 'goodvibes' | 'goodvibes-agent';
  readonly sessionId?: string | undefined;
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly cwd?: string | undefined;
  readonly recentMessages?: readonly { readonly role: string; readonly preview: string }[] | undefined;
  readonly extraNotes?: string | undefined;
}

export interface BugCommandContext {
  readonly collectBugDiagnostics?: ((note?: string) => Promise<BugBundleDiagnosticPayload> | BugBundleDiagnosticPayload) | undefined;
  readonly print: (text: string) => void;
  readonly renderRequest?: (() => void) | undefined;
}

/**
 * Create a secret-scrubbed diagnostic zip archive (using jszip when available,
 * falling back to a single redacted JSON diagnostic bundle).
 */
export async function createRedactedBugArchive(
  payload: BugBundleDiagnosticPayload,
  outputDir?: string,
): Promise<{ readonly path: string; readonly format: 'zip' | 'json'; readonly redactedCount: number }> {
  const targetDir = outputDir === undefined
    ? mkdtempSync(join(tmpdir(), 'goodvibes-bug-'))
    : outputDir;
  if (outputDir !== undefined) mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const rawSummary = JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      product: payload.product,
      version: payload.version,
      platform: process.platform,
      arch: process.arch,
      bunVersion: typeof Bun !== 'undefined' ? Bun.version : process.version,
      sessionId: payload.sessionId ?? 'none',
      model: payload.model ?? 'unknown',
      provider: payload.provider ?? 'unknown',
      cwd: payload.cwd ?? process.cwd(),
      note: payload.extraNotes ?? '',
      recentMessages: payload.recentMessages ?? [],
    },
    null,
    2,
  );
  const scrubbed = redactDiagnosticText(rawSummary);
  const redactedCount = scrubbed === rawSummary ? 0 : 1;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const slug = randomUUID();

  let zipBytes: Uint8Array | null = null;
  try {
    const jszipMod = await import('jszip');
    const JSZipCtor = jszipMod.default ?? (jszipMod as unknown as new () => { file: (n: string, d: string) => void; generateAsync: (o: { type: 'uint8array' }) => Promise<Uint8Array> });
    const zip = new JSZipCtor();
    zip.file('diagnostics.json', scrubbed);
    zip.file(
      'README.txt',
      [
        `GoodVibes diagnostic bug bundle (${payload.product} v${payload.version})`,
        'All known API keys, tokens, passwords, and authorization headers were scrubbed before archiving.',
        'Review diagnostics.json before attaching to a public issue.',
      ].join('\n'),
    );
    zipBytes = await zip.generateAsync({ type: 'uint8array' });
  } catch {
    zipBytes = null;
  }

  if (zipBytes !== null) {
    const zipPath = join(targetDir, `goodvibes-bug-${stamp}-${slug}.zip`);
    writeFileSync(zipPath, zipBytes, { mode: 0o600, flag: 'wx' });
    return { path: zipPath, format: 'zip', redactedCount };
  }
  const jsonPath = join(targetDir, `goodvibes-bug-${stamp}-${slug}.json`);
  writeFileSync(jsonPath, scrubbed, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  return { path: jsonPath, format: 'json', redactedCount };
}

const BUG_TERMINAL_ONLY = 'Diagnostic bug bundles capture the active terminal session.';

/**
 * `/bug` slash command shared between `goodvibes` (TUI) and `goodvibes-agent` (Agent).
 * Packages a secret-scrubbed diagnostic zip archive for issue reports.
 */
export function createBugCommand<Ctx extends BugCommandContext>(product: 'goodvibes' | 'goodvibes-agent', version: string): DescribedCommand<Ctx> {
  return defineCommand<Ctx>({
    name: 'bug',
    title: 'Create diagnostic bug bundle',
    summary: 'Package a secret-scrubbed diagnostic zip archive for bug reports.',
    group: 'System',
    report: 'bug.bundle',
    actions: [
      {
        id: 'bug.bundle',
        label: 'Package a diagnostic bug bundle',
        word: 'bundle',
        inputs: [
          {
            id: 'note',
            label: 'Bug description',
            help: 'Optional short description of the problem to include in the diagnostic bundle.',
            kind: 'text',
            required: { default: '', defaultMeans: 'include no extra description note' },
            freeTextReason: 'A bug note is written in the person\'s own words.',
            typed: { tail: true },
          },
        ],
        sentence: 'Create a secret-scrubbed diagnostic bug bundle.',
        done: 'Created a secret-scrubbed diagnostic bug bundle.',
        touches: 'this-machine',
        lasts: 'kept',
        risk: 'none',
        operator: { terminalOnly: BUG_TERMINAL_ONLY },
        example: { note: 'streaming stalled after reconnect' },
        async run(values: ActionValues, ctx: Ctx) {
          const note = String(values['note'] ?? '').trim();
          const diag = ctx.collectBugDiagnostics
            ? await ctx.collectBugDiagnostics(note || undefined)
            : { product, version, ...(note ? { extraNotes: note } : {}) };
          const archive = await createRedactedBugArchive(diag);
          ctx.print(
            `Diagnostic bundle written (${archive.format}, secrets scrubbed): ${archive.path}\nReview the file before sharing it in an issue report.`,
          );
          ctx.renderRequest?.();
        },
      },
    ],
  });
}
