import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PLACES } from '@goodvibes/engine/terminal-shell/places';
import { collectCommandReferenceEntries, renderCommandReferenceMarkdown } from '../input/command-reference.ts';

const DOC_PATH = join(import.meta.dir, '..', '..', 'docs', 'commands-reference.md');

describe('commands-reference.md drift check', () => {
  test('committed docs/commands-reference.md matches live command and Places registries byte-for-byte', () => {
    const entries = collectCommandReferenceEntries();
    expect(entries.some((entry) => entry.command.name === 'work')).toBe(true);
    expect(PLACES.length).toBeGreaterThan(0);

    const rendered = renderCommandReferenceMarkdown(entries, PLACES);
    const committed = readFileSync(DOC_PATH, 'utf8');

    expect(committed).toBe(rendered);
  });
});
