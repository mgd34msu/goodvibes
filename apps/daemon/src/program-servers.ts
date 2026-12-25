/**
 * MCP servers the outside programs have in their own settings: which of them needs a sign-in, the
 * sign-in itself, and what the user wants of one in GoodVibes. The programs' files are never touched,
 * and the sign-ins stay with the programs.
 */
import {
  canLeaveOutServer,
  isSameServer,
  PROGRAM_NAMES,
  ProgramServerSchema,
  type DriverId,
  type ProgramServer,
  type ProgramServerChoice,
  type ProgramServerRef,
  type ProgramSignIn,
} from '@goodvibes/contracts';
import { SignInFlows, type DriverRegistry, type HarnessProviderService } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { ActiveDriverSessionEntry } from './daemon-context.ts';

const SETTING = 'drivers.mcpServers';

function keyOf({ driverId, profileId, name }: ProgramServerRef): string {
  return JSON.stringify([driverId, profileId ?? '', name]);
}

export class ProgramServers {
  private readonly flows = new SignInFlows();
  /** The sessions in which the user was told, by server. */
  private readonly told = new Map<string, Set<string>>();

  constructor(
    private readonly sink: EventSink,
    private readonly drivers: DriverRegistry,
    private readonly programs: HarnessProviderService,
    private readonly sessions: Map<string, ActiveDriverSessionEntry>,
    private readonly folderOf: (sessionId: string) => string | undefined,
    private readonly changed: (servers: readonly ProgramServer[]) => void,
  ) {}

  list(): readonly ProgramServer[] {
    const stored = this.sink.getSetting<unknown>(SETTING, []);
    return Array.isArray(stored) ? stored.flatMap((entry) => ProgramServerSchema.safeParse(entry).data ?? []) : [];
  }

  /** The servers a program is started without, by name. */
  leftOut(driverId: DriverId, profileId: string | undefined): readonly string[] {
    return this.list()
      .filter((server) => server.leftOut && isSameServer(server, { driverId, profileId, name: server.name }))
      .map(({ name }) => name);
  }

  private find(ref: ProgramServerRef): ProgramServer | undefined {
    return this.list().find((server) => isSameServer(server, ref));
  }

  private save(ref: ProgramServerRef, state: Pick<ProgramServer, 'signedIn' | 'leftOut' | 'quiet'>): ProgramServer {
    const { driverId, profileId, name } = ref;
    const server = { driverId, ...(profileId ? { profileId } : {}), name, ...state };
    if (this.sink.isClosed()) return server;
    const others = this.list().filter((known) => !isSameServer(known, ref));
    const all = Object.keys(state).length > 0 ? [...others, server] : others;
    this.sink.setSetting(SETTING, all);
    this.changed(all);
    return server;
  }

  /** The program works without the server because it needs a sign-in. Returns whether to tell the user so. */
  noteMissingSignIn(sessionId: string, ref: ProgramServerRef): boolean {
    const known = this.find(ref);
    if (known?.signedIn) this.save(ref, {});
    if (known?.leftOut || known?.quiet) return false;
    const told = this.told.get(keyOf(ref)) ?? new Set();
    this.told.set(keyOf(ref), told);
    if (told.has(sessionId)) return false;
    told.add(sessionId);
    return true;
  }

  choose(ref: ProgramServerRef, choice: ProgramServerChoice): ProgramServer {
    if (choice === 'leave-out' && !canLeaveOutServer(ref)) {
      throw new Error(`${PROGRAM_NAMES[ref.driverId]} cannot leave out a server with the name "${ref.name}".`);
    }
    return this.save(ref, choice === 'leave-out' ? { leftOut: true } : choice === 'quiet' ? { quiet: true } : {});
  }

  /** A conversation's own program signs in; Codex can also do it when that has ended. A second sign-in joins the first. */
  signIn(sessionId: string, ref: ProgramServerRef, options: { readonly remote: boolean; readonly device: string }): Promise<ProgramSignIn> {
    const { driverId, profileId, name } = ref;
    const { remote, device } = options;
    const program = PROGRAM_NAMES[driverId];
    return this.programs.signIns.start({
      key: JSON.stringify(['mcp-server', keyOf(ref)]),
      driverId,
      account: { profileId },
      server: name,
      method: 'mcp-server',
      device,
      source: this.flows,
      begin: async () => {
        if (this.programs.isUpdating?.(driverId)) throw new Error(`${program} is being updated. Sign in when that is done.`);
        const entry = this.sessions.get(sessionId);
        const running = entry && this.isOnAccount(entry, ref) ? entry : undefined;
        const run = running?.session.signInToServer?.(name, remote)
          ?? this.drivers.get(driverId)?.signInToServer?.(name, { profileId, remote, cwd: this.folderOf(sessionId) ?? process.cwd() });
        if (!run) throw new Error(`${program} is not running in this conversation. Send it a message, then sign in.`);
        return this.flows.start('mcp-server', `Asking ${program}…`, async (stage) => {
          if (running) running.serverSignIns = (running.serverSignIns ?? 0) + 1;
          try {
            await run(stage);
          } finally {
            if (running?.serverSignIns) running.serverSignIns -= 1;
          }
          this.signedIn(ref, running);
        });
      },
    });
  }

  private isOnAccount({ session, profileId }: ActiveDriverSessionEntry, ref: ProgramServerRef): boolean {
    return isSameServer({ driverId: session.driverId, profileId, name: ref.name }, ref);
  }

  private signedIn(ref: ProgramServerRef, by: ActiveDriverSessionEntry | undefined): void {
    this.told.delete(keyOf(ref));
    this.save(ref, { signedIn: true });
    for (const entry of this.sessions.values()) {
      if (entry !== by && this.isOnAccount(entry, ref)) void entry.session.reconnectServer?.(ref.name).catch(() => {});
    }
  }

  dispose(): Promise<void> {
    return this.flows.dispose();
  }
}
