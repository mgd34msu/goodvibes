// Proves: The checked-in Google setup runbook matches renderGoogleSetupRunbook() byte-for-byte so manual fallback instructions cannot drift from the live setup plan.
// Red when: setup-plan.ts or setup-runbook.ts changes without regenerating packages/engine/docs/google-setup-runbook.md (leaving stale commands or missing steps).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { renderGoogleSetupRunbook, RUNBOOK_RELATIVE_PATH } from '../platform/src/platform/google/setup-runbook.ts';

const DOC_PATH = join(import.meta.dir, '..', RUNBOOK_RELATIVE_PATH);

describe('google-setup-runbook.md drift check', () => {
  test('committed docs/google-setup-runbook.md matches renderGoogleSetupRunbook() byte-for-byte', () => {
    const rendered = renderGoogleSetupRunbook();
    expect(rendered.length).toBeGreaterThan(0);

    const committed = readFileSync(DOC_PATH, 'utf8');
    expect(committed).toBe(rendered);
  });
});
