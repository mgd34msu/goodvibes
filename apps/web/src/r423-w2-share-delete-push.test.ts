import { describe, expect, test } from 'bun:test';
import {
  extractShareTokenFromLocation,
  formatSessionDeleteOutcome,
  redeemShareToken,
} from './App.tsx';
import { syncPushMetadataToServiceWorker } from './lib/push-client.ts';

describe('R423-W2 WebUI helpers: guest share links, safe session delete, and SW push metadata sync', () => {
  test('extractShareTokenFromLocation parses hash, query, and path share URLs and scrubs the token cleanly', () => {
    expect(
      extractShareTokenFromLocation({
        pathname: '/',
        search: '',
        hash: '#/share/gv_share_tok_123',
      }),
    ).toEqual({
      token: 'gv_share_tok_123',
      cleanedUrl: '/#/chat',
    });

    expect(
      extractShareTokenFromLocation({
        pathname: '/app',
        search: '?foo=1&share=gv_share_tok_456&bar=2',
        hash: '#/work',
      }),
    ).toEqual({
      token: 'gv_share_tok_456',
      cleanedUrl: '/app?foo=1&bar=2#/work',
    });

    expect(
      extractShareTokenFromLocation({
        pathname: '/share/gv_share_tok_789',
        search: '',
        hash: '',
      }),
    ).toEqual({
      token: 'gv_share_tok_789',
      cleanedUrl: '/#/chat',
    });

    expect(
      extractShareTokenFromLocation({
        pathname: '/',
        search: '',
        hash: '#/chat',
      }),
    ).toBeNull();
  });

  test('redeemShareToken sends JSON POST /api/share/redeem with credentials=include and handles success, passcode, and errors', async () => {
    const seen: Array<{ readonly url: string; readonly init?: RequestInit | undefined }> = [];
    const fetchOk = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, init });
      return Response.json({
        ok: true,
        principalKind: 'guest',
        shareId: 'sh_1',
        role: 'comment',
        sessionId: 'sess_shared_1',
        expiresAt: 1_900_000_000_000,
      });
    };

    const okRes = await redeemShareToken('tok_abc', { fetchImpl: fetchOk });
    expect(okRes).toEqual({
      ok: true,
      shareId: 'sh_1',
      role: 'comment',
      sessionId: 'sess_shared_1',
      expiresAt: 1_900_000_000_000,
    });
    expect(seen[0]!.url).toBe('/api/share/redeem');
    expect(seen[0]!.init?.method).toBe('POST');
    expect(seen[0]!.init?.credentials).toBe('include');
    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({ token: 'tok_abc', includeTicket: true });

    const fetchPasscode = async (): Promise<Response> =>
      Response.json(
        { ok: false, code: 'SHARE_PASSCODE_REQUIRED', reason: 'passcode_required', message: 'Passcode required' },
        { status: 403 },
      );
    const passRes = await redeemShareToken('tok_locked', { fetchImpl: fetchPasscode });
    expect(passRes.ok).toBe(false);
    if (!passRes.ok) {
      expect(passRes.needsPasscode).toBe(true);
    }

    const fetchExpired = async (): Promise<Response> =>
      Response.json(
        { ok: false, code: 'SHARE_EXPIRED', reason: 'expired', message: 'Share link rejected (expired)' },
        { status: 401 },
      );
    const expRes = await redeemShareToken('tok_old', { fetchImpl: fetchExpired });
    expect(expRes.ok).toBe(false);
    if (!expRes.ok) {
      expect(expRes.needsPasscode).toBeUndefined();
      expect(expRes.message).toContain('expired');
    }
  });

  test('formatSessionDeleteOutcome surfaces preserved managed worktree warnings clearly', () => {
    expect(formatSessionDeleteOutcome({ ok: true })).toEqual({
      preserved: false,
      message: 'Deleted chat session',
    });

    const preserved = formatSessionDeleteOutcome({
      ok: true,
      worktreePreserved: true,
      worktreePath: '/tmp/wt-branch-1',
      warning: 'Preserved dirty managed worktree at /tmp/wt-branch-1 with 2 unmerged commits.',
    });
    expect(preserved).toEqual({
      preserved: true,
      worktreePath: '/tmp/wt-branch-1',
      message: 'Preserved dirty managed worktree at /tmp/wt-branch-1 with 2 unmerged commits.',
    });
  });

  test('syncPushMetadataToServiceWorker syncs only same-origin non-secret metadata and clears on null', async () => {
    const posted: unknown[] = [];
    const origWindow = globalThis.window;
    const origNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'window', {
      value: { location: { origin: 'https://gv.example' } },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        serviceWorker: {
          ready: Promise.resolve({
            active: {
              postMessage(msg: unknown) {
                posted.push(msg);
              },
            },
          }),
        },
      },
      configurable: true,
    });
    try {
      // Cross-origin host is never synced to SW
      await syncPushMetadataToServiceWorker({
        deviceId: 'dev_remote',
        endpoint: 'https://push.example/1',
        hostScope: 'https://peer.example',
      });
      expect(posted).toHaveLength(0);

      // Same-origin host syncs non-secret metadata only
      await syncPushMetadataToServiceWorker({
        deviceId: 'dev_local',
        endpoint: 'https://push.example/2',
        hostScope: 'https://gv.example',
      });
      expect(posted).toEqual([
        {
          type: 'goodvibes-push-meta-sync',
          deviceId: 'dev_local',
          endpoint: 'https://push.example/2',
          hostScope: 'https://gv.example',
        },
      ]);

      // Null clears persisted SW metadata
      await syncPushMetadataToServiceWorker(null);
      expect(posted[1]).toEqual({ type: 'goodvibes-push-meta-clear' });
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true });
    }
  });
});
