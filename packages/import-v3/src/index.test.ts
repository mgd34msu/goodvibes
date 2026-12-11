import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from '@goodvibes/kernel';
import { importFromV3 } from './index.ts';

describe('import-v3', () => {
  test('imports projects, settings, and companion chat JSONL without modifying v3 source files', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-'));
    const sink = new EventSink(':memory:');
    try {
      writeFileSync(join(v3Dir, 'settings.json'), JSON.stringify({ theme: 'midnight', secrets: { key: 'skip-me' } }), 'utf8');
      writeFileSync(join(v3Dir, 'projects.json'), JSON.stringify([{ id: 'p1', name: 'my-repo', rootPath: '/tmp/my-repo' }]), 'utf8');
      mkdirSync(join(v3Dir, 'chats'), { recursive: true });
      const chatRaw = [
        JSON.stringify({ role: 'user', content: 'Hello v3' }),
        JSON.stringify({ role: 'assistant', content: 'Hello from v3' }),
      ].join('\n');
      writeFileSync(join(v3Dir, 'chats', 'c1.jsonl'), chatRaw, 'utf8');

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.settingsImported).toBe(1);
      expect(report.projectsImported).toBe(1);
      expect(report.sessionsImported).toBe(1);
      expect(report.messagesImported).toBe(2);
      expect(sink.getSetting('v3.theme', '')).toBe('midnight');
      expect(sink.getSetting<unknown>('v3.secrets', undefined)).toBeUndefined();
      expect(sink.getShellSnapshot().projects[0]?.name).toBe('my-repo');
      expect(sink.getSessionDetail('v3_c1')?.messages.length).toBe(2);

      // Source v3 files remain 100% untouched
      expect(readFileSync(join(v3Dir, 'chats', 'c1.jsonl'), 'utf8')).toBe(chatRaw);
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
    }
  });
});
