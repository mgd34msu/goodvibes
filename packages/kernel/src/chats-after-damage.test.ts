import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { putChatsTogether } from './chats-after-damage.ts';
import { EventSink } from './event-sink.ts';
import { SessionEngine } from './session-engine.ts';

test('every message that outlasts damage is shown: on both sides of a lost one, and in a chat or project whose entry is lost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-after-damage-'));
  const sink = new EventSink(join(dir, 'goodvibes.db'));
  const engine = new SessionEngine(sink);
  try {
    const one = engine.upsertProject({ name: 'one', path: join(dir, 'one') });
    const two = engine.upsertProject({ name: 'two', path: join(dir, 'two') });
    const at = Date.now();
    /** Ten messages, each below the one before it, as in a chat with branches. */
    const chatIn = (projectId: string, file: string): string => {
      const { id: sessionId } = engine.createSession({ projectId, title: 'Chat', driverId: 'native' });
      sink.commit(Array.from({ length: 10 }, (_, k) => ({
        sessionId,
        event: {
          type: 'message.upserted' as const,
          message: {
            id: `${sessionId}-${k}`, sessionId, role: k % 2 ? 'assistant' as const : 'user' as const, content: `${k} ${file}`, deliveryState: 'sent' as const,
            branchId: 'b', ...(k > 0 ? { parentId: `${sessionId}-${k - 1}` } : {}), createdAt: at + k, updatedAt: at + k,
          },
        },
      })));
      sink.db.query('UPDATE sessions SET active_leaf_id = ? WHERE id = ?').run(`${sessionId}-9`, sessionId);
      return sessionId;
    };
    const withGap = chatIn(one.id, 'x');
    const withoutEntry = chatIn(two.id, join(two.path, 'file.ts'));
    sink.db.query('DELETE FROM messages WHERE id IN (?, ?)').run(`${withGap}-4`, `${withGap}-5`);
    sink.db.query('DELETE FROM sessions WHERE id = ?').run(withoutEntry);
    sink.db.query('DELETE FROM projects WHERE id = ?').run(one.id);
    sink.db.query("DELETE FROM events WHERE type <> 'project.upserted'").run();

    expect(putChatsTogether(sink.db, dir, { projects: true, sessions: true, messages: true }))
      .toEqual({ projectsBack: 1, projectsWithoutFolder: 0, chatsBack: 1, chatsInLastProject: 0, messagesJoined: 1 });
    expect(sink.listMessages(withGap).map(({ id }) => id)).toEqual([0, 1, 2, 3, 6, 7, 8, 9].map((k) => `${withGap}-${k}`));
    expect(sink.listMessages(withoutEntry)).toHaveLength(10);
    // Its first message is the title, cut where a title ends
    expect(sink.getSession(withoutEntry)).toMatchObject({ projectId: two.id, title: expect.stringMatching(/^0 \//), status: 'idle' });
    expect(sink.allProjects().find(({ id }) => id === one.id)?.path).toBe(one.path);
  } finally {
    engine.dispose();
    sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
