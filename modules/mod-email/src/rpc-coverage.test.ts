import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { ExposureTracker } from '@goodvibes/policy';
import { createEmailModule } from './index.ts';

function makeRpcHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_email_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeFakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): typeof fetch {
  return Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return handler(url, init);
    },
    { preconnect: () => {} },
  );
}

describe('mod-email RPC coverage', () => {
  test('email.accounts.sync syncs Gmail inbox delta and email.accounts.remove deletes account & secrets', async () => {
    const db = new Database(':memory:');
    const secretMap = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secretMap.get(k),
      set: (k: string, v: string) => { secretMap.set(k, v); },
      delete: (k: string) => secretMap.delete(k),
    };
    const fakeFetch = makeFakeFetch(async (url) => {
      if (url.includes('/messages?')) {
        return Response.json({
          messages: [{ id: 'msg_101' }],
          historyId: '5001',
        });
      }
      if (url.includes('/messages/msg_101')) {
        return Response.json({
          id: 'msg_101',
          historyId: '5001',
          internalDate: String(Date.now()),
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'sender@example.test' },
              { name: 'To', value: 'owner@example.test' },
              { name: 'Subject', value: 'Hello RPC' },
            ],
            body: { data: Buffer.from('Test message body', 'utf8').toString('base64url') },
          },
        });
      }
      return new Response('not found', { status: 404 });
    });

    try {
      const mod = createEmailModule(db, new ExposureTracker(), undefined, {
        secretStore,
        fetchImpl: fakeFetch,
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // Unknown account fails closed on sync and returns false on remove
      await expect(harness.call('email.accounts.sync', { accountId: 'missing_acct' })).rejects.toThrow(/Unknown email account/);
      expect(await harness.call('email.accounts.remove', { id: 'missing_acct' })).toEqual({ removed: false });

      const acct = await harness.call('email.accounts.register', {
        id: 'acct_gmail_1',
        label: 'Gmail Test',
        provider: 'gmail-oauth',
        emailAddress: 'owner@example.test',
        credentials: {
          accessToken: ['gmail', 'access', 'tok', 'unit'].join('_'),
          expiresAt: Date.now() + 3_600_000,
        },
      });
      expect(isRecord(acct) && acct.id).toBe('acct_gmail_1');
      expect(secretMap.has('email.account.acct_gmail_1')).toBe(true);

      const synced = await harness.call('email.accounts.sync', { accountId: 'acct_gmail_1', limit: 10 });
      expect(synced).toEqual({ synced: 1, provider: 'gmail-oauth', goesOn: false });

      // Remove clears both SQLite row and encrypted credentials
      expect(await harness.call('email.accounts.remove', { id: 'acct_gmail_1' })).toEqual({ removed: true });
      expect(secretMap.has('email.account.acct_gmail_1')).toBe(false);
      expect(await harness.call('email.accounts.remove', { id: 'acct_gmail_1' })).toEqual({ removed: false });

      // Schema validation rejects out-of-range limit and blank ID
      await expect(harness.call('email.accounts.sync', { accountId: 'acct_gmail_1', limit: 0 })).rejects.toThrow();
      await expect(harness.call('email.accounts.sync', { accountId: 'acct_gmail_1', limit: 51 })).rejects.toThrow();
      await expect(harness.call('email.accounts.remove', { id: '' })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('email.drafts.delete deletes saved local drafts and returns false when absent', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createEmailModule(db, new ExposureTracker());
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      expect(await harness.call('email.drafts.delete', { id: 'missing_draft' })).toEqual({ deleted: false });

      const saved = await harness.call('email.drafts.save', {
        toAddr: 'colleague@example.test',
        subject: 'Status update',
        body: 'Draft body text',
        syncRemote: false,
      });
      const draftId = isRecord(saved) && isRecord(saved.draft) && typeof saved.draft.id === 'string'
        ? saved.draft.id
        : isRecord(saved) && typeof saved.id === 'string'
          ? saved.id
          : null;
      expect(draftId).not.toBeNull();

      expect(await harness.call('email.drafts.delete', { id: draftId })).toEqual({ deleted: true });
      expect(await harness.call('email.drafts.delete', { id: draftId })).toEqual({ deleted: false });

      await expect(harness.call('email.drafts.delete', { id: '' })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
