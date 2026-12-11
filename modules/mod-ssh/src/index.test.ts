import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { SshService } from './index.ts';

describe('mod-ssh', () => {
  test('validates SSH hosts against option injection/metadata SSRF and executes via -- delimiter', async () => {
    const db = new Database(':memory:');
    try {
      const invoked: string[][] = [];
      const svc = new SshService(db, async (args) => {
        invoked.push([...args]);
        return { exitCode: 0, stdout: 'Linux box 6.8', stderr: '' };
      });
      expect(() => svc.upsertHost({ label: 'bad', host: '-oProxyCommand=sh', username: 'ops' })).toThrow();
      expect(() => svc.upsertHost({ label: 'meta', host: '169.254.169.254', username: 'ops' })).toThrow();
      const host = svc.upsertHost({ label: 'build-box', host: 'build.internal.example', port: 2222, username: 'deploy' });
      const res = await svc.exec({ hostId: host.id, command: 'uname -a' });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('Linux box');
      expect(invoked[0]?.slice(-3)).toEqual(['--', 'deploy@build.internal.example', 'uname -a']);
      expect(svc.deleteHost(host.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
