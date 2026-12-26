import { describe, expect, test } from 'bun:test';
import { postRpc, type SendRequest } from '@goodvibes/client-runtime';
import { RPC_ANSWER_PART_HEADER } from '@goodvibes/contracts';
import { rpcParts } from './rpc-parts.ts';

describe('calls that go in parts', () => {
  test('a large message and its large answer arrive whole over a line that breaks and a service that restarts', async () => {
    // Long enough that one of the parts would end in the middle of a character
    const params = { sessionId: 's1', content: '\u{1F600}漢 "ü"\n'.repeat(200_000) };
    const sentParts: string[] = [];
    const fetchedParts: string[] = [];
    const arrived: unknown[] = [];
    let restarted = false;
    const send: SendRequest = async (path, init) => {
      const { searchParams } = new URL(path, 'http://service');
      const id = searchParams.get('id') ?? '';
      const part = searchParams.get('part');
      if (init.method === 'DELETE') return rpcParts.forget(id);
      if (init.method === 'GET') {
        if (fetchedParts.push(part ?? '') === 5) throw new Error('the line broke on the way back');
        return rpcParts.get(id, Number(part));
      }
      const sent = new Uint8Array(await new Response(init.body ?? null).arrayBuffer());
      if (part !== null) {
        if (sentParts.push(part) === 3) throw new Error('the line broke');
        return rpcParts.add(id, Number(part), Number(searchParams.get('of')), sent);
      }
      if (!restarted) {
        restarted = true;
        rpcParts.forget((JSON.parse(new TextDecoder().decode(sent)) as { parts: { id: string } }).parts.id);
      }
      const call = rpcParts.read(sent);
      if (!call.ok) return call.refusal;
      arrived.push(JSON.parse(new TextDecoder().decode(call.body)));
      const partBytes = Number(new Headers(init.headers).get(RPC_ANSWER_PART_HEADER));
      return Response.json({ parts: rpcParts.hold(new TextEncoder().encode(JSON.stringify({ ok: true, result: params })), partBytes) });
    };
    const call = { method: 'turn.send', params, repeatable: false };
    const relay = { isConnected: true };

    await expect(postRpc(send, call, relay)).rejects.toThrow('the line broke');
    await expect(postRpc(send, call, relay)).rejects.toThrow('the line broke on the way back');
    const answer = await postRpc(send, call, relay);

    expect(arrived).toEqual([{ method: 'turn.send', params }]);
    expect(JSON.parse(answer.text)).toEqual({ ok: true, result: params });
    // A broken line costs what was on its way, six parts at most, and the restart costs all of them
    expect(sentParts.length).toBeLessThanOrEqual(2 * new Set(sentParts).size + 6);
    expect(fetchedParts.length).toBeLessThanOrEqual(new Set(fetchedParts).size + 6);
  });
});
