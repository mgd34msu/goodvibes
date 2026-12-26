import { afterEach, describe, expect, test } from 'bun:test';
import { cacheStepUpMintedWsTicket } from './step-up-answer.ts';
import {
  clearCachedStepUpWsTickets,
  createStepUpAwareFetch,
  extractStepUpPrompt,
  isStepUpRequiredError,
  nextStepUpPromptId,
} from './step-up-rpc.ts';

afterEach(() => {
  clearCachedStepUpWsTickets();
});

describe('isStepUpRequiredError classification', () => {
  test('does not misclassify ordinary errors containing standalone 428 numbers as WebAuthn step-up challenges', () => {
    expect(isStepUpRequiredError(new Error('PR #428 cannot be merged due to conflicts'))).toBe(false);
    expect(isStepUpRequiredError(new Error('SyntaxError at line 428 column 12'))).toBe(false);
    expect(isStepUpRequiredError(new Error('Process exited with pid 428'))).toBe(false);
    expect(isStepUpRequiredError(new Error('Wrote 428 bytes to stdout'))).toBe(false);
    expect(isStepUpRequiredError('Issue 428 not found')).toBe(false);
  });

  test('detects genuine structured and HTTP 428 / STEP_UP_REQUIRED challenges', () => {
    expect(isStepUpRequiredError({ status: 428, message: 'Passkey required' })).toBe(true);
    expect(isStepUpRequiredError({ code: 'STEP_UP_REQUIRED', message: 'Verify' })).toBe(true);
    expect(isStepUpRequiredError(new Error('HTTP 428 Precondition Required'))).toBe(true);
    expect(isStepUpRequiredError(new Error('RPC failed (428)'))).toBe(true);
    expect(isStepUpRequiredError(new Error('Daemon returned status: 428'))).toBe(true);
    expect(isStepUpRequiredError(new Error('428 STEP_UP_REQUIRED: Passkey required'))).toBe(true);
    expect(isStepUpRequiredError(new Error('Step-up verification required for this action'))).toBe(true);
  });
});

describe('step-up prompt identity and bearer-scoped WS ticket cache', () => {
  test('extractStepUpPrompt assigns distinct monotonic promptIds even for identical RPC method/path/sessionId', () => {
    const p1 = extractStepUpPrompt(
      { code: 'STEP_UP_REQUIRED', message: 'Passkey required' },
      { method: 'WS', path: '/ws/approval.resolve', sessionId: 'sess_1' },
    );
    const p2 = extractStepUpPrompt(
      { code: 'STEP_UP_REQUIRED', message: 'Passkey required' },
      { method: 'WS', path: '/ws/approval.resolve', sessionId: 'sess_1' },
    );
    expect(p1?.promptId).toBeDefined();
    expect(p2?.promptId).toBeDefined();
    expect(p1?.promptId).not.toBe(p2?.promptId);
    expect(nextStepUpPromptId()).not.toBe(p2?.promptId);
  });

  test('cached step-up WS ticket is strictly bound to its bearer token and evicted on clearCachedStepUpWsTickets', async () => {
    let baseFetchCalls = 0;
    const fakeBaseFetch = (async () => {
      baseFetchCalls += 1;
      return new Response(JSON.stringify({ ok: true, ticket: 'fresh_ticket' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const wrappedFetch = createStepUpAwareFetch(fakeBaseFetch);
    cacheStepUpMintedWsTicket('https://box.tailnet.ts.net', 'stepup_ticket_A', Date.now() + 30_000, 'tok_user_A');

    // Different bearer token on the same endpoint MUST NOT consume or replay tok_user_A's ticket
    const wrongResp = await wrappedFetch('https://box.tailnet.ts.net/api/ws-ticket', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_user_B' },
    });
    const wrongJson = (await wrongResp.json()) as { ticket: string };
    expect(wrongJson.ticket).toBe('fresh_ticket');
    expect(baseFetchCalls).toBe(1);

    // Matching bearer token consumes the single-use cached ticket exactly once
    const rightResp = await wrappedFetch('https://box.tailnet.ts.net/api/ws-ticket', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_user_A' },
    });
    const rightJson = (await rightResp.json()) as { ticket: string };
    expect(rightJson.ticket).toBe('stepup_ticket_A');
    expect(baseFetchCalls).toBe(1);

    // Second request with same bearer token falls through to baseFetch
    const secondResp = await wrappedFetch('https://box.tailnet.ts.net/api/ws-ticket', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_user_A' },
    });
    const secondJson = (await secondResp.json()) as { ticket: string };
    expect(secondJson.ticket).toBe('fresh_ticket');
    expect(baseFetchCalls).toBe(2);

    // clearCachedStepUpWsTickets drops unconsumed cached tickets immediately
    cacheStepUpMintedWsTicket('https://box.tailnet.ts.net', 'stepup_ticket_C', Date.now() + 30_000, 'tok_user_A');
    clearCachedStepUpWsTickets();
    const afterClearResp = await wrappedFetch('https://box.tailnet.ts.net/api/ws-ticket', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_user_A' },
    });
    const afterClearJson = (await afterClearResp.json()) as { ticket: string };
    expect(afterClearJson.ticket).toBe('fresh_ticket');
    expect(baseFetchCalls).toBe(3);
  });
});
