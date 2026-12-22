import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createInitialClientState,
  relayBase64UrlEncode,
} from '@goodvibes/client-runtime';
import { AutomationView } from './AutomationView.tsx';
import { OidcAdminPanel } from './OidcSsoControls.tsx';
import { PersonalView } from './PersonalView.tsx';
import { PlacesView, registerBrowserPasskey } from './PlacesView.tsx';
import { WorkView } from './WorkView.tsx';

const noop = (): void => {};

describe('WebUI workstream 3 controls & helpers', () => {
  test('registerBrowserPasskey completes begin -> navigator.credentials.create -> complete with base64url payloads', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const challengeRaw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const challengeB64 = relayBase64UrlEncode(challengeRaw);
    const clientDataBytes = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: challengeB64 }));
    const attestationBytes = new Uint8Array([0xa1, 0x63, 0x66, 0x6d, 0x74]);

    let receivedPublicKey: PublicKeyCredentialCreationOptions | undefined;

    const result = await registerBrowserPasskey({
      label: 'Work Laptop Touch ID',
      origin: 'https://gv.example.com',
      hostname: 'gv.example.com',
      callRpc: async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
        calls.push({ method, params });
        if (method === 'stepup.registration.begin') {
          return {
            challenge: challengeB64,
            principalId: 'owner',
            rpId: 'gv.example.com',
            label: 'Work Laptop Touch ID',
            issuedAt: 1000,
            expiresAt: 121_000,
          } as T;
        }
        return {
          credentialId: 'cred_abc123',
          label: 'Work Laptop Touch ID',
          algorithm: 'ES256',
        } as T;
      },
      credentialsCreate: async (opts) => {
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

  test('PlacesView renders fixed channel formats, DLQ section, passkey registration, and QR admin scope toggle', () => {
    const state = createInitialClientState();
    const channelsHtml = renderToStaticMarkup(
      <PlacesView client={null} state={state} initialTab="channels" onNotify={noop} />,
    );
    expect(channelsHtml).toContain('Target project: Auto');
    expect(channelsHtml).toContain('Failed Channel Deliveries');

    const remoteHtml = renderToStaticMarkup(
      <PlacesView client={null} state={state} initialTab="remote" onNotify={noop} />,
    );
    expect(remoteHtml).toContain('Allow approvals');
    expect(remoteHtml).toContain('Register Passkey');
    expect(remoteHtml).toContain('Step-Up Passkeys');
  });

  test('AutomationView renders multi-step DAG workflow builder with kind selector and Add Step', () => {
    const state = createInitialClientState();
    const html = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." onNotify={noop} />,
    );
    expect(html).toContain('Define DAG Workflow');
    expect(html).toContain('Add Step');
    expect(html).toContain('approval');
    expect(html).toContain('Step 1');
  });

  test('OidcAdminPanel renders role, roleMapping, workspaceIds, and email/domain allowlist fields', () => {
    const html = renderToStaticMarkup(
      <OidcAdminPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(html).toContain('OIDC default role');
    expect(html).toContain('Allowed workspace IDs');
    expect(html).toContain('Allowed email domains');
    expect(html).toContain('Allowed emails');
    expect(html).toContain('OIDC role mapping');
  });

  test('WorkView approvals tab renders Interrupted Side-Effect Recovery panel and PersonalView renders Payments shell', () => {
    const state = createInitialClientState();
    const workHtml = renderToStaticMarkup(
      <WorkView client={null} state={state} initialTab="approvals" onSelectSession={noop} onNotify={noop} />,
    );
    expect(workHtml).toContain('Interrupted Side-Effect Recovery');

    const personalHtml = renderToStaticMarkup(
      <PersonalView client={null} state={state} onNotify={noop} />,
    );
    expect(personalHtml).toContain('Personal Operations');
  });
});
