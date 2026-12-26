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

  test('PlacesView renders fixed channel formats, Telegram quarantine queue, schedule run history, companion tokens, native push creds, and cluster mesh group controls', () => {
    const state = createInitialClientState();
    const channelsHtml = renderToStaticMarkup(
      <PlacesView client={null} state={state} initialTab="channels" onNotify={noop} />,
    );
    expect(channelsHtml).toContain('Target project: Auto');
    expect(channelsHtml).toContain('Messages That Did Not Arrive');
    expect(channelsHtml).toContain('Telegram Unknown-Sender Quarantine');
    expect(channelsHtml).toContain('Quarantine unknown senders on Telegram Start Polling');
    expect(channelsHtml).not.toMatch(/\b\d{18}\b/);

    const schedulesHtml = renderToStaticMarkup(
      <PlacesView client={null} state={state} initialTab="schedules" onNotify={noop} />,
    );
    expect(schedulesHtml).toContain('Schedule Run History');

    const remoteHtml = renderToStaticMarkup(
      <PlacesView client={null} state={state} initialTab="remote" onNotify={noop} />,
    );
    expect(remoteHtml).toContain('Allow approvals');
    expect(remoteHtml).toContain('Register Passkey');
    expect(remoteHtml).toContain('Step-Up Passkeys');
    expect(remoteHtml).toContain('Companion Operator Tokens');
    expect(remoteHtml).toContain('Mint Companion Token');
    expect(remoteHtml).toContain('Native Mobile Push Credentials (APNs / FCM)');
    expect(remoteHtml).toContain('Save APNs Credentials');
    expect(remoteHtml).toContain('Save FCM Credentials');

    const infraHtml = renderToStaticMarkup(
      <PlacesView client={null} state={state} initialTab="infra" onNotify={noop} />,
    );
    expect(infraHtml).toContain('Cluster Mesh Group');
    expect(infraHtml).toContain('Local Mesh Node ID');
    expect(infraHtml).toContain('Create Mesh Group');
    expect(infraHtml).toContain('Admit Peer');
    expect(infraHtml).toContain('Join Mesh Group');
    expect(infraHtml).toContain('Connect Peer');
    expect(infraHtml).toContain('Register Worker with Exact Mesh Node ID');
  });

  test('AutomationView renders multi-step DAG workflow builder, hooks runner selector, trigger grants, and schedule run history', () => {
    const state = createInitialClientState();
    const html = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." onNotify={noop} />,
    );
    expect(html).toContain('Define DAG Workflow');
    expect(html).toContain('Add Step');
    expect(html).toContain('approval');
    expect(html).toContain('Step 1');
    expect(html).toContain('Schedule Runs');

    const hooksHtml = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." initialTab="hooks" onNotify={noop} />,
    );
    expect(hooksHtml).toContain('Hook runner type');
    expect(hooksHtml).toContain('Rule (pattern)');
    expect(hooksHtml).toContain('Command');
    expect(hooksHtml).toContain('HTTP');

    const triggersHtml = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." initialTab="triggers" onNotify={noop} />,
    );
    expect(triggersHtml).toContain('Register Trigger Action Grant');
    expect(triggersHtml).toContain('Action Grants');

    const schedHtml = renderToStaticMarkup(
      <AutomationView client={null} state={state} activeCwd="." initialTab="schedules" onNotify={noop} />,
    );
    expect(schedHtml).toContain('Schedule Run History');
  });

  test('OidcAdminPanel renders role, roleMapping, workspaceIds, email/domain allowlist fields, and sign-out warning', () => {
    const html = renderToStaticMarkup(
      <OidcAdminPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(html).toContain('OIDC default role');
    expect(html).toContain('Allowed workspace IDs');
    expect(html).toContain('Allowed email domains');
    expect(html).toContain('Allowed emails');
    expect(html).toContain('OIDC role mapping');
    expect(html).toContain('signs out existing OIDC sessions');
  });

  test('WorkView approvals tab renders Interrupted Side-Effect Recovery panel and PersonalView renders Calendar ICS Subscriptions', () => {
    const state = createInitialClientState();
    const workHtml = renderToStaticMarkup(
      <WorkView
        client={null} state={state} initialTab="approvals" onSelectSession={noop} usageMachines={[]} onOpenConversation={noop} onNotify={noop}
      />,
    );
    expect(workHtml).toContain('Interrupted Side-Effect Recovery');

    const personalHtml = renderToStaticMarkup(
      <PersonalView client={null} state={state} onNotify={noop} />,
    );
    expect(personalHtml).toContain('Personal Operations');
    expect(personalHtml).toContain('ICS Calendar Subscriptions');
    expect(personalHtml).toContain('Subscribe ICS Feed');
  });
});
