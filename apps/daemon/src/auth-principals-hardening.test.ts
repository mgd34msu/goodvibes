import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineModule, type EventEnvelope, type ModuleContext, type RpcMethodRegistration, type ShellSnapshot } from '@goodvibes/contracts';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { PolicyGate } from '@goodvibes/policy';
import type { ExportRedactionContext } from '@goodvibes/redaction';
import {
  buildFleetReadFilterForPrincipal,
  createDaemonAuthManager,
  createWorkspaceContainmentTools,
  PEER_DENIED_EVENT_DOMAINS,
  reclampAllSessionCeilingsForLiveGlobal,
  reclampSessionCeilingForLiveGlobal,
  registerPrincipalRedactionProvider,
  requestPrincipalStorage,
  RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeSnapshotForPrincipal,
  writeSessionCeiling,
  type AuthPrincipal,
} from './auth-principals.ts';

describe('auth-principals workspace containment, relay sweep, and event sanitization', () => {
  test('wrapModuleWithWorkspaceContainment excludes gitlab.* projectPath slugs while enforcing real workspace paths', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-gitlab-ws-'));
    const sink = new EventSink(':memory:');
    try {
      sink.commit([
        {
          event: {
            type: 'project.upserted',
            project: {
              id: 'proj_1',
              name: 'Main',
              path: wsDir,
              createdAt: 1000,
              updatedAt: 1000,
            },
          },
        },
      ]);
      const tools = createWorkspaceContainmentTools(sink);

      const captured: Record<string, unknown> = {};
      const mod = defineModule({
        manifest: {
          id: 'test-gitlab',
          name: 'Test GitLab',
          version: '1.0.0',
          kind: 'forge',
          description: 'test',
          capabilities: ['gitlab.mrs.list', 'contracts.create'],
        },
        setup(ctx) {
          ctx.registerRpc({
            method: 'gitlab.mrs.list',
            riskClass: 'network',
            description: 'list mrs',
            inputSchema: z.object({ projectPath: z.string() }),
            handler: async (p) => {
              captured['gitlab'] = p.projectPath;
              return p.projectPath;
            },
          });
          ctx.registerRpc({
            method: 'contracts.create',
            riskClass: 'write',
            description: 'local projectPath',
            inputSchema: z.object({ projectPath: z.string() }),
            handler: async (p) => {
              captured['contracts'] = p.projectPath;
              return p.projectPath;
            },
          });
        },
      });

      const wrapped = tools.wrapModuleWithWorkspaceContainment(mod, () => true);
      const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
      const fakeCtx = {
        registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
          handlers.set(reg.method, reg.handler as (input: unknown) => Promise<unknown>);
        },
      } as unknown as ModuleContext;
      await wrapped.setup(fakeCtx);

      // Owner call to gitlab.mrs.list preserves remote slug verbatim (does NOT prepend process.cwd())
      const ownerPrincipal: AuthPrincipal = { kind: 'owner' };
      const ownerSlug = await requestPrincipalStorage.run(ownerPrincipal, () =>
        handlers.get('gitlab.mrs.list')!({ projectPath: 'acme/web-app' }),
      );
      expect(ownerSlug).toBe('acme/web-app');
      expect(captured['gitlab']).toBe('acme/web-app');

      // Non-admin network-scoped device can also pass remote GitLab slug without workspace-containment rejection
      const devicePrincipal: AuthPrincipal = { kind: 'device', deviceId: 'dev_net', scopes: ['network'] };
      const devSlug = await requestPrincipalStorage.run(devicePrincipal, () =>
        handlers.get('gitlab.mrs.list')!({ projectPath: 'org/sub/service' }),
      );
      expect(devSlug).toBe('org/sub/service');

      // Non-GitLab RPCs with projectPath STILL enforce registered workspace containment for non-admin devices
      await expect(
        requestPrincipalStorage.run(devicePrincipal, () =>
          handlers.get('contracts.create')!({ projectPath: '/tmp/outside-unregistered' }),
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    } finally {
      sink.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('a connection without full rights works in the folder it was shown, and never in another of the same name', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-shown-'));
    const [mine, other, tree] = [join(base, 'alice', 'work', 'api'), join(base, 'alice', 'old', 'api'), join(base, 'alice', 'trees', 'fix')];
    for (const folder of [mine, other, tree]) mkdirSync(folder, { recursive: true });
    const sink = new EventSink(':memory:');
    try {
      const engine = new SessionEngine(sink, new PolicyGate());
      const project = engine.upsertProject({ name: 'Api', path: mine });
      const twin = engine.upsertProject({ name: 'Old Api', path: other });
      engine.createSession({ projectId: project.id, title: 'In a worktree', worktreePath: tree });
      engine.createSession({ projectId: twin.id, title: 'Not for the sign-in', worktreePath: join(base, 'alice', 'trees') });
      const snapshot: ShellSnapshot = {
        cursor: 0, permissionMode: 'plan', autonomyLevel: 'off', defaultDriver: 'native', providerDrivers: {},
        projects: sink.listProjects(), sessions: sink.listSessions(), approvals: [], fleet: [], previews: [], drivers: [],
      };
      const { assertContainedInRegisteredProject } = createWorkspaceContainmentTools(sink);
      const nameless = (): ExportRedactionContext => ({ userName: 'alice', homeDirectory: join(base, 'alice') });
      const signIn: AuthPrincipal = { kind: 'user', userId: 'u1', role: 'editor', workspaceIds: [project.id], authSource: 'oidc' };
      const phone: AuthPrincipal = { kind: 'device', deviceId: 'dev_phone', scopes: ['session:read', 'session:write'] };
      for (const principal of [signIn, phone]) {
        registerPrincipalRedactionProvider(principal, nameless);
        const shown = await sanitizeSnapshotForPrincipal(snapshot, principal);
        expect(JSON.stringify(shown)).not.toContain('alice');
        const inUse = (folder: string | undefined): string => requestPrincipalStorage.run(principal, () => assertContainedInRegisteredProject(folder ?? ''));
        expect(inUse(shown.projects.find(({ id }) => id === project.id)?.path)).toBe(realpathSync(mine));
        expect(inUse(shown.sessions.find(({ projectId }) => projectId === project.id)?.worktreePath)).toBe(realpathSync(tree));
      }
      const asSignIn = (folder: string) => (): string => requestPrincipalStorage.run(signIn, () => assertContainedInRegisteredProject(folder));
      for (const folder of [`[workspace]/${twin.id}/api`, '[workspace]/api', other, `[workspace]/${project.id}/api/../../old/api`]) {
        expect(asSignIn(folder)).toThrow('in none of the projects');
      }
    } finally {
      sink.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('severRevokedRelayPipes sets includeUnpresented=false when service is active and true when disabled', () => {
    const sink = new EventSink(':memory:');
    try {
      const seenOptions: Array<{ readonly includeUnpresented?: boolean | undefined }> = [];
      let activeSvc: {
        revokeExpiredPairingRelayCodes: () => number;
        relayCodes: { isCodeActive: (code: string) => boolean };
      } | null = {
        revokeExpiredPairingRelayCodes: () => 0,
        relayCodes: { isCodeActive: () => true },
      };

      const auth = createDaemonAuthManager({
        token: 'owner-secret-token-value',
        host: '127.0.0.1',
        requestedPort: 4878,
        browserSessionTtlMs: 60_000,
        sink,
        policy: new PolicyGate(),
        clockNow: () => Date.now(),
        getHub: () => null,
        getBoundPort: () => 4878,
        isDaemonStopped: () => false,
        getRemoteAccessService: () => activeSvc as unknown as ReturnType<Parameters<typeof createDaemonAuthManager>[0]['getRemoteAccessService']>,
        getRelayReachabilityController: () => ({
          closeConnectionsPresenting: (
            _pred: (code: string | undefined) => boolean,
            _reason?: string,
            opts?: { readonly includeUnpresented?: boolean | undefined },
          ) => {
            seenOptions.push(opts ?? {});
            return 0;
          },
        } as unknown as ReturnType<Parameters<typeof createDaemonAuthManager>[0]['getRelayReachabilityController']>),
        getCloudflareService: () => null,
        getPeerLinksStore: () => null,
      });

      auth.severRevokedRelayPipes('routine-sweep');
      expect(seenOptions.at(-1)?.includeUnpresented).toBe(false);

      activeSvc = null;
      auth.severRevokedRelayPipes('module-disabled');
      expect(seenOptions.at(-1)?.includeUnpresented).toBe(true);
    } finally {
      sink.close();
    }
  });

  test('sanitizeEventEnvelopeForPrincipal drops pty/preview/settings/approval & host fleet nodes and hides the owner\'s personal data', () => {
    expect(PEER_DENIED_EVENT_DOMAINS.has('approval')).toBe(true);
    expect(RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has('pty')).toBe(true);
    expect(RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has('preview')).toBe(true);
    expect(RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has('settings')).toBe(true);
    expect(RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has('approval')).toBe(true);

    const peer: AuthPrincipal = {
      kind: 'device',
      deviceId: 'peer_1',
      scopes: ['session:read', 'session:write'],
      peerCeiling: 'ask',
    };
    const restrictedDevice: AuthPrincipal = {
      kind: 'device',
      deviceId: 'dev_ro',
      scopes: ['session:read'],
    };
    const scopedDevice: AuthPrincipal = {
      kind: 'device',
      deviceId: 'dev_scoped',
      scopes: ['session:read'],
      sessionId: 'sess-allowed',
    };
    const owner: AuthPrincipal = { kind: 'owner' };
    const redactionCtx = {
      homeDirectory: '/home/alice',
      userName: 'alice',
      secretValues: ['super-secret-value-999'],
      profileValues: ['alice@private.example'],
    };

    const ptyEnv: EventEnvelope = {
      seq: 1,
      eventId: 'ev1',
      ts: 1000,
      event: { type: 'pty.output', ptyId: 'pty_1', chunk: 'owner shell output' },
    };
    expect(sanitizeEventEnvelopeForPrincipal(ptyEnv, peer, redactionCtx)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(ptyEnv, restrictedDevice, redactionCtx)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(ptyEnv, owner, redactionCtx)).toEqual(ptyEnv);

    const approvalEnv: EventEnvelope = {
      seq: 2,
      eventId: 'ev2',
      ts: 1001,
      sessionId: 'sess-allowed',
      event: {
        type: 'approval.requested',
        approval: {
          id: 'appr_1',
          sessionId: 'sess-allowed',
          turnId: 't1',
          callId: 'c1',
          toolName: 'bash',
          riskClass: 'exec',
          summary: 'rm -rf /tmp/foo',
          status: 'pending',
          createdAt: 1001,
        },
      },
    };
    expect(sanitizeEventEnvelopeForPrincipal(approvalEnv, peer, redactionCtx)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(approvalEnv, restrictedDevice, redactionCtx)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(approvalEnv, scopedDevice, redactionCtx)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(approvalEnv, owner, redactionCtx)).toEqual(approvalEnv);

    const obsFleetEnv: EventEnvelope = {
      seq: 3,
      eventId: 'ev3',
      ts: 1002,
      event: {
        type: 'fleet.upserted',
        node: {
          id: 'obs_1234',
          kind: 'session',
          driverId: 'claude-code',
          label: 'Observed process',
          status: 'running',
          isBackgroundService: false,
          updatedAt: 1002,
        },
      },
    };
    expect(sanitizeEventEnvelopeForPrincipal(obsFleetEnv, peer, redactionCtx)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(obsFleetEnv, restrictedDevice, redactionCtx)).toBeNull();

    const projectEnv: EventEnvelope = {
      seq: 4,
      eventId: 'ev4',
      ts: 1003,
      event: {
        type: 'project.upserted',
        project: {
          id: 'p1',
          name: 'my-repo',
          path: '/home/alice/code/my-repo',
          createdAt: 1003,
          updatedAt: 1003,
        },
      },
    };
    const peerProj = sanitizeEventEnvelopeForPrincipal(projectEnv, peer, redactionCtx);
    expect(peerProj).not.toBeNull();
    if (peerProj && peerProj.event.type === 'project.upserted') {
      expect(peerProj.event.project.path).toBe('[workspace]/my-repo');
    }

    const sessionEnv: EventEnvelope = {
      seq: 5,
      eventId: 'ev5',
      ts: 1004,
      sessionId: 'sess-other',
      event: {
        type: 'session.updated',
        session: {
          id: 'sess-other',
          projectId: 'p1',
          title: 'Contact alice@private.example with super-secret-value-999',
          driverId: 'native',
          status: 'idle',
          activeTurnId: null,
          worktreePath: '/home/alice/.goodvibes/v4/worktrees/wt1',
          createdAt: 1004,
          updatedAt: 1004,
        },
      },
    };
    // Session-scoped device cannot see another session's events
    expect(sanitizeEventEnvelopeForPrincipal(sessionEnv, scopedDevice, redactionCtx)).toBeNull();

    // Peer gets worktreePath and the owner's personal data stripped, everything else as it is
    const peerSess = sanitizeEventEnvelopeForPrincipal(sessionEnv, peer, redactionCtx);
    expect(peerSess).not.toBeNull();
    if (peerSess && peerSess.event.type === 'session.updated') {
      expect(peerSess.event.session.worktreePath).toBeUndefined();
      expect(peerSess.event.session.title).not.toContain('alice@private.example');
      expect(peerSess.event.session.title).toContain('super-secret-value-999');
    }
  });

  test('D1 M-01: reclampSessionCeilingForLiveGlobal preserves stricter session overrides while reclampAll restores global unlock ceilings', () => {
    const sink = new EventSink(':memory:');
    try {
      const policy = new PolicyGate();
      const engine = new SessionEngine(sink, policy);
      const proj = engine.upsertProject({ name: 'P', path: tmpdir() });
      const strictSess = engine.createSession({ projectId: proj.id, title: 'Stricter Session' });
      const dynSess = engine.createSession({ projectId: proj.id, title: 'Dynamic Ceiling Session' });

      sink.setSetting('permissions.mode', 'just-vibes');
      sink.setSetting('autonomy.level', 'max');
      writeSessionCeiling(sink, strictSess.id, { permissionCeiling: 'just-vibes', autonomyCeiling: 'max' });
      writeSessionCeiling(sink, dynSess.id, { permissionCeiling: 'just-vibes', autonomyCeiling: 'max' });

      // A stricter `plan` / `off` override stays below its ceiling
      engine.setSessionOverrides(strictSess.id, { permissionMode: 'plan', autonomyLevel: 'off' });
      const changed = reclampSessionCeilingForLiveGlobal(sink, engine, policy, strictSess.id);
      expect(changed).toBe(false);
      expect(engine.getSessionOverrides(strictSess.id)?.permissionMode).toBe('plan');
      expect(engine.getSessionOverrides(strictSess.id)?.autonomyLevel).toBe('off');

      // Dynamic non-tightened session still locks down and restores up to its ceiling across global transitions
      engine.setSessionOverrides(dynSess.id, { permissionMode: 'just-vibes', autonomyLevel: 'max' });
      sink.setSetting('permissions.mode', 'plan');
      sink.setSetting('autonomy.level', 'off');
      const locked = reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      expect(locked.has(dynSess.id)).toBe(true);
      expect(engine.getSessionOverrides(dynSess.id)?.permissionMode).toBe('plan');
      sink.setSetting('permissions.mode', 'yolo');
      sink.setSetting('autonomy.level', 'max');
      const unlocked = reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      expect(unlocked.has(dynSess.id)).toBe(true);
      expect(engine.getSessionOverrides(dynSess.id)?.permissionMode).toBe('just-vibes');
    } finally {
      sink.close();
    }
  });

  test('D4 H-01 / L-06: buildFleetReadFilterForPrincipal sets hideHostProcesses and principalKey per principal tier', () => {
    const owner: AuthPrincipal = { kind: 'owner' };
    const adminDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-admin', scopes: ['admin', 'session:read'] };
    const restrictedDevice: AuthPrincipal = { kind: 'device', deviceId: 'dev-restricted', scopes: ['session:read', 'exec'] };
    const peer: AuthPrincipal = { kind: 'device', deviceId: 'peer-1', scopes: ['session:read'], peerCeiling: 'ask' };

    const ownerFilter = buildFleetReadFilterForPrincipal(owner);
    expect(ownerFilter.isPeer).toBe(false);
    expect(ownerFilter.hideHostProcesses).toBe(false);
    expect(ownerFilter.hideApprovalDetails).toBe(false);
    expect(ownerFilter.principalKey).toBe('owner');

    const adminFilter = buildFleetReadFilterForPrincipal(adminDevice);
    expect(adminFilter.isPeer).toBe(false);
    expect(adminFilter.hideHostProcesses).toBe(false);
    expect(adminFilter.hideApprovalDetails).toBe(false);
    expect(adminFilter.principalKey).toBe('device:dev-admin');

    const restrictedFilter = buildFleetReadFilterForPrincipal(restrictedDevice);
    expect(restrictedFilter.isPeer).toBe(false);
    expect(restrictedFilter.hideHostProcesses).toBe(true);
    expect(restrictedFilter.hideApprovalDetails).toBe(true);
    expect(restrictedFilter.principalKey).toBe('device:dev-restricted');

    const peerFilter = buildFleetReadFilterForPrincipal(peer);
    expect(peerFilter.isPeer).toBe(true);
    expect(peerFilter.hideHostProcesses).toBe(true);
    expect(peerFilter.hideApprovalDetails).toBe(true);
    expect(peerFilter.principalKey).toBe('device:peer-1');
  });
});
