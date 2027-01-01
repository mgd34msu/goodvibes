import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { AccountCodeUsedError, AccountNotAddedError } from './allowed-accounts.ts';
import { ChannelManager, type ChannelInboundMessage } from './index.ts';

function withManager(run: (mgr: ChannelManager, passedOn: ChannelInboundMessage[]) => void): void {
  const db = new Database(':memory:');
  const passedOn: ChannelInboundMessage[] = [];
  const mgr = new ChannelManager(db, undefined, undefined, { onInboundMessage: (m) => { passedOn.push(m); } });
  try {
    run(mgr, passedOn);
  } finally {
    mgr.dispose();
    db.close();
  }
}

describe('accounts that can write on a channel', () => {
  test('nobody can write on Slack, Discord or open WhatsApp until an account is added, and a saved change counts at once', () => {
    withManager((mgr, passedOn) => {
      for (const [kind, target, sender] of [
        ['slack', 'C0123', 'U_ME'],
        ['discord', '111222333', '444555666777888999'],
        ['whatsapp', '100:*', '15551234567'],
      ] as const) {
        const ch = mgr.upsertProfile({ kind, label: kind, target });
        const write = () => mgr.receiveInbound({ channelId: ch.id, sender, content: `hello from ${kind}` });
        expect(write).toThrow(AccountNotAddedError);
        mgr.upsertProfile({ id: ch.id, kind, label: kind, allowedSenderIds: [sender] });
        expect(write().content).toBe(`hello from ${kind}`);
        mgr.upsertProfile({ id: ch.id, kind, label: kind, allowedSenderIds: null });
        expect(write).toThrow(AccountNotAddedError);
      }
      expect(passedOn.map((m) => m.content)).toEqual(['hello from slack', 'hello from discord', 'hello from whatsapp']);
    });
  });

  test('the one-time code adds the account it is sent from once, only on its own channel, and is not passed on', () => {
    withManager((mgr, passedOn) => {
      const ops = mgr.upsertProfile({ kind: 'slack', label: 'Ops', target: 'C_OPS' });
      const eng = mgr.upsertProfile({ kind: 'slack', label: 'Eng', target: 'C_ENG' });
      const first = ops.accountCode ?? '';
      expect(first).toMatch(/^GV-/);
      const { code } = mgr.createAccountCode(ops.id);
      const send = (channelId: string, sender: string, content: string, externalMessageId?: string) =>
        mgr.receiveInbound({ channelId, sender, content, ...(externalMessageId ? { externalMessageId } : {}) });

      expect(() => send(ops.id, 'U_ME', first)).toThrow(AccountNotAddedError);
      expect(() => send(eng.id, 'U_ME', code)).toThrow(AccountNotAddedError);
      expect(() => send(ops.id, 'U_ME', `<@BOT> ${code.toLowerCase()}`, 'm1')).toThrow(AccountCodeUsedError);
      // Slack reports a message that mentions the app twice; the second report is not passed on either.
      expect(() => send(ops.id, 'U_ME', `<@BOT> ${code}`, 'm1')).toThrow(/Duplicate/);
      expect(() => send(ops.id, 'U_NOT_ADDED', code)).toThrow(AccountNotAddedError);
      expect(passedOn).toEqual([]);

      const saved = mgr.getProfile(ops.id);
      expect(saved?.allowedSenderIds).toEqual(['U_ME']);
      expect(saved?.accountCode).toBeUndefined();
      send(ops.id, 'U_ME', 'run the tests');
      expect(passedOn.map((m) => m.content)).toEqual(['run the tests']);
    });
  });

  test('ntfy, Home Assistant and WhatsApp with a set number need no account', () => {
    withManager((mgr, passedOn) => {
      for (const [kind, target] of [
        ['ntfy', 'https://ntfy.example.test/alerts'],
        ['homeassistant', 'notify.phone'],
        ['whatsapp', '100:+15551234567'],
      ] as const) {
        const ch = mgr.upsertProfile({ kind, label: kind, target });
        expect(ch.accountRequired).toBeUndefined();
        expect(() => mgr.createAccountCode(ch.id)).toThrow(/needs no code/);
        mgr.receiveInbound({ channelId: ch.id, sender: '15551234567', content: kind });
      }
      expect(passedOn.map((m) => m.content)).toEqual(['ntfy', 'homeassistant', 'whatsapp']);
    });
  });
});
