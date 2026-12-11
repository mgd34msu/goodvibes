import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { intersectModeCeiling, PeerLinkStore } from './index.ts';

describe('mod-peer-links', () => {
  test('never elevates above host ceiling, verifies hashed tokens in constant time, and supports revocation', () => {
    const db = new Database(':memory:');
    try {
      expect(intersectModeCeiling('ask', 'yolo')).toBe('ask');
      expect(intersectModeCeiling('just-vibes', 'plan')).toBe('plan');

      const store = new PeerLinkStore(db);
      const { link, bearerToken } = store.createLink({
        label: 'gpu-node',
        url: 'https://gpu.tail.ts.net:4410',
        linkOrigin: 'tailnet:gpu-node',
        requestedCeiling: 'yolo',
        hostCeiling: 'jev-decides',
      });
      expect(link.modeCeiling).toBe('jev-decides');
      expect(JSON.stringify(store.listLinks())).not.toContain(bearerToken);

      const ok = store.verifyToken(link.id, bearerToken, 'ask');
      expect(ok.valid).toBe(true);
      expect(ok.effectiveCeiling).toBe('ask');
      expect(store.verifyToken(link.id, 'wrong-token', 'yolo').valid).toBe(false);

      expect(store.revokeLink(link.id)).toBe(true);
      expect(store.verifyToken(link.id, bearerToken, 'yolo').valid).toBe(false);
    } finally {
      db.close();
    }
  });
});
