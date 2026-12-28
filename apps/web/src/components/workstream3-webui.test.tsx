import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createInitialClientState,
  relayBase64UrlEncode,
} from '@goodvibes/client-runtime';
import { HOOK_RUNNERS } from '@goodvibes/contracts';
import { AutomationView } from './AutomationView.tsx';
import { PersonalView } from './PersonalView.tsx';
import { registerPasskey } from '../lib/register-passkey.ts';
import { WorkView } from './WorkView.tsx';

const noop = (): void => {};

describe('WebUI workstream 3 controls & helpers', () => {
  test('registerPasskey completes begin -> navigator.credentials.create -> complete with base64url payloads', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const challengeRaw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const challengeB64 = relayBase64UrlEncode(challengeRaw);
    const clientDataBytes = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: challengeB64 }));
    const attestationBytes = new Uint8Array([0xa1, 0x63, 0x66, 0x6d, 0x74]);

    let receivedPublicKey: PublicKeyCredentialCreationOptions | undefined;

    const result = await registerPasskey({
      label: 'Work Laptop Touch ID',
      origin: 'https://gv.example.com',
      hostname: 'gv.example.com',
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === 'stepup.registration.begin') {
          return {
            challenge: challengeB64,
            principalId: 'owner',
            rpId: 'gv.example.com',
            label: 'Work Laptop Touch ID',
            issuedAt: 1000,
            expiresAt: 121_000,
          };
        }
        return {
          credentialId: 'cred_abc123',
          label: 'Work Laptop Touch ID',
          algorithm: 'ES256',
        };
      },
      create: async (opts) => {
        receivedPublicKey = opts.publicKey;
        const attResponse: AuthenticatorAttestationResponse = {
          clientDataJSON: clientDataBytes.buffer,
          attestationObject: attestationBytes.buffer,
          getAuthenticatorData: () => new ArrayBuffer(0),
          getPublicKey: () => null,
          getPublicKeyAlgorithm: () => -7,
          getTransports: () => [],
        };
        const cred: PublicKeyCredential = {
          type: 'public-key',
          id: 'cred_abc123',
          rawId: new ArrayBuffer(0),
          authenticatorAttachment: null,
          response: attResponse,
          getClientExtensionResults: () => ({}),
          toJSON: () => ({}),
        };
        return cred;
      },
    });

    expect(result.credentialId).toBe('cred_abc123');
    expect(calls.map((c) => c.method)).toEqual(['stepup.registration.begin', 'stepup.registration.complete']);
    expect(receivedPublicKey?.rp.id).toBe('gv.example.com');
    expect(receivedPublicKey?.challenge instanceof ArrayBuffer).toBe(true);
    expect(receivedPublicKey?.user.id instanceof ArrayBuffer).toBe(true);
    expect(calls[1]?.params?.['challenge']).toBe(challengeB64);
    expect(calls[1]?.params?.['clientDataJSONBase64Url']).toBe(relayBase64UrlEncode(clientDataBytes));
    expect(calls[1]?.params?.['attestationObjectBase64Url']).toBe(relayBase64UrlEncode(attestationBytes));
    expect(calls[1]?.params?.['expectedOrigin']).toBe('https://gv.example.com');
  });

  test('AutomationView renders multi-step DAG workflow builder, hooks runner selector, trigger grants, and schedule run history', () => {
    const state = createInitialClientState();
    const html = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." onOpenChat={noop} onNotify={noop} />,
    );
    expect(html).toContain('New Workflow');
    expect(html).toContain('Add Step');
    expect(html).toContain('approval');
    expect(html).toContain('Step 1');
    expect(html).toContain('Schedules');

    const hooksHtml = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." onOpenChat={noop} initialTab="hooks" onNotify={noop} />,
    );
    expect(hooksHtml).toContain('How it decides');
    for (const runner of Object.values(HOOK_RUNNERS)) expect(hooksHtml).toContain(runner);

    const triggersHtml = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." onOpenChat={noop} initialTab="triggers" onNotify={noop} />,
    );
    expect(triggersHtml).toContain('New Command for Triggers');
    expect(triggersHtml).toContain('Commands for Triggers');

    const schedHtml = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." onOpenChat={noop} initialTab="schedules" onNotify={noop} />,
    );
    expect(schedHtml).toContain('New Schedule');
  });

  test('WorkView approvals tab renders the actions cut off by a restart and PersonalView renders Calendar ICS Subscriptions', () => {
    const state = createInitialClientState();
    const workHtml = renderToStaticMarkup(
      <WorkView
        client={null} state={state} initialTab="approvals" onSelectSession={noop} usageMachines={[]} onOpenConversation={noop} onNotify={noop}
      />,
    );
    expect(workHtml).toContain('Cut off by a restart');

    const personalHtml = renderToStaticMarkup(
      <PersonalView client={null} state={state} onNotify={noop} />,
    );
    expect(personalHtml).toContain('Calendar Feeds');
    expect(personalHtml).toContain('Follow Feed');
  });
});
