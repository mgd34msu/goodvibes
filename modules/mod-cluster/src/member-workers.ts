/**
 * Every machine of the group is among those that take work, by itself, from joining until it is removed. Whether it
 * takes any is said once for the whole group, so that it holds on all machines.
 */
import type { Database } from 'bun:sqlite';
import { isIP } from 'node:net';
import { z } from 'zod';
import { isSameName, ownNames } from '@goodvibes/contracts';
import { deleteWorkerAuthToken, getWorkerAuthToken, setWorkerAuthToken } from './job-lease.ts';
import { machineNamePath } from './machine-names.ts';
import type { ClusterGroupRuntime } from './mesh-group-runtime.ts';
import type { ClusterMemberView, ClusterSecretStore } from './mesh-types.ts';

const LISTED_KEY = 'workers.members';

/** Among the settings the machines of the group share. */
const takesWorkPath = (nodeId: string): string => `machines.${nodeId}.takesWork`;

interface WorkerRow {
  readonly id: string;
  readonly label: string;
  readonly endpoint: string;
  readonly capabilities_json: string;
  readonly draining: number;
}

export interface MemberWorkersPort {
  readonly db: Database;
  readonly group: ClusterGroupRuntime;
  readonly secretStore: ClusterSecretStore;
  now(): number;
  /** Where that machine can be reached, as far as is known. */
  addressesOf(nodeId: string): readonly string[];
}

export class MemberWorkers {
  /** What the list was last made from. */
  private seen = '';

  constructor(private readonly port: MemberWorkersPort) {}

  /** The machines of the group by their ids, this one too; none while there is no group. */
  private members(): Map<string, ClusterMemberView> {
    const { inGroup, members } = this.port.group.getStatus();
    return new Map((inGroup ? members : []).filter(({ revoked }) => !revoked).map((member) => [member.nodeId, member]));
  }

  nameOfMember(nodeId: string): string | undefined {
    return this.members().get(nodeId)?.label;
  }

  /** Calls a machine like this in the whole group; without a name, after its computer again. The answer is what it is called now. */
  rename(nodeId: string, name: string): string {
    const { group } = this.port;
    const others = this.members();
    const machine = others.get(nodeId);
    if (!machine) throw new Error('This machine is not in the group any more.');
    // Left as it is, a name that comes from the computer goes on following the computer.
    if (name === machine.label) return name;
    others.delete(nodeId);
    const other = [...others.values()].find(({ label }) => isSameName(label, name));
    if (other) throw new Error(`"${other.label}" is another machine of the group. Choose another name.`);
    if (name) group.setReplicatedConfig(machineNamePath(nodeId), name);
    else if (group.givenName(nodeId)) group.setReplicatedConfig(machineNamePath(nodeId), undefined, true);
    this.sync();
    return this.nameOfMember(nodeId) ?? name;
  }

  /** Undefined as long as nobody has said it. */
  takesWork(nodeId: string): boolean | undefined {
    const entry = this.port.group.getConfigReplica().entries[takesWorkPath(nodeId)];
    return entry && !entry.deleted && typeof entry.value === 'boolean' ? entry.value : undefined;
  }

  /** False when that machine is not in the group. */
  setTakesWork(nodeId: string, takesWork: boolean): boolean {
    if (!this.members().has(nodeId)) return false;
    this.port.group.setReplicatedConfig(takesWorkPath(nodeId), takesWork);
    // The group may hear of it only when this machine is linked for the first time.
    this.markTakesWork(nodeId, takesWork);
    return true;
  }

  private markTakesWork(nodeId: string, takesWork: boolean): void {
    this.port.db.query('UPDATE mod_cluster_nodes SET draining = ? WHERE id = ?').run(takesWork ? 0 : 1, nodeId);
  }

  /** Brings the list in line with the group. A machine that was entered by hand stays, or becomes the member it is. */
  sync(isEntered = false): void {
    const { db } = this.port;
    const members = this.members();
    const states = [...members].map(([id, { label, hostName }]) => (
      { id, label, hostName, takesWork: this.takesWork(id), addresses: this.port.addressesOf(id) }
    ));
    const now = JSON.stringify(states);
    if (now === this.seen && !isEntered) return;
    db.transaction(() => {
      const listed = this.listed();
      for (const id of listed) if (!members.has(id)) db.query('DELETE FROM mod_cluster_nodes WHERE id = ?').run(id);
      for (const [id, { label }] of members) {
        const isHere = id === this.port.group.nodeId;
        db.query(`
          INSERT INTO mod_cluster_nodes (id, label, endpoint, capabilities_json, last_heartbeat_at, created_at)
          VALUES (?, ?, '', '[]', ?, ?)
          ON CONFLICT(id) DO UPDATE SET label = excluded.label
        `).run(id, label, isHere ? this.port.now() : 0, this.port.now());
      }
      for (const row of this.rows()) {
        const id = members.has(row.id) ? undefined : this.memberEnteredAs(row, members);
        if (id !== undefined) this.takeOver(row, id);
      }
      this.tellApart([...members.values()].map(({ label }) => label), this.rows().filter(({ id }) => !members.has(id)));
      for (const { id, takesWork } of states) if (takesWork !== undefined) this.markTakesWork(id, takesWork);
      const ids = [...members.keys()];
      if (JSON.stringify(ids) !== JSON.stringify(listed)) {
        db.query('INSERT OR REPLACE INTO mod_cluster_meta (key, value_json) VALUES (?, ?)').run(LISTED_KEY, JSON.stringify(ids));
      }
    })();
    this.seen = now;
  }

  private rows(): WorkerRow[] {
    return this.port.db.query<WorkerRow, []>('SELECT id, label, endpoint, capabilities_json, draining FROM mod_cluster_nodes ORDER BY created_at, id').all();
  }

  /** What was entered by hand is called neither like a machine of the group nor like another one that was. */
  private tellApart(members: readonly string[], enteredByHand: readonly WorkerRow[]): void {
    const names = ownNames([...members, ...enteredByHand.map(({ label }) => label)]).slice(members.length);
    for (const [index, { id, label }] of enteredByHand.entries()) {
      const name = names[index];
      if (name !== undefined && name !== label) this.port.db.query('UPDATE mod_cluster_nodes SET label = ? WHERE id = ?').run(name, id);
    }
  }

  private listed(): readonly string[] {
    const row = this.port.db.query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?').get(LISTED_KEY);
    return row ? z.array(z.string()).parse(JSON.parse(row.value_json)) : [];
  }

  /** The member that was entered by hand under an id of its own. By its name only when no other computer is called the same. */
  private memberEnteredAs(row: WorkerRow, members: ReadonlyMap<string, ClusterMemberView>): string | undefined {
    const host = hostOf(row.endpoint);
    const ids = [...members.keys()];
    const names = [row.label.trim().toLowerCase(), host, ...(isIP(host) ? [] : [firstPart(host)])];
    const [named, ...othersNamed] = ids.filter((id) => {
      const hostName = members.get(id)!.hostName.trim().toLowerCase();
      return names.includes(hostName) || names.includes(firstPart(hostName));
    });
    if (named !== undefined && othersNamed.length === 0) return named;
    const [atHost, ...othersAtHost] = ids.filter((id) => this.port.addressesOf(id).some((address) => hostOf(address) === host));
    return othersAtHost.length === 0 ? atHost : undefined;
  }

  /** What was entered by hand goes over to the member. */
  private takeOver(row: WorkerRow, memberId: string): void {
    const { db, secretStore } = this.port;
    const member = this.rows().find(({ id }) => id === memberId);
    if (!member) return;
    const capabilities = new Set([...capabilitiesOf(member), ...capabilitiesOf(row)]);
    db.query('UPDATE mod_cluster_nodes SET endpoint = ?, capabilities_json = ?, draining = ? WHERE id = ?')
      .run(member.endpoint || row.endpoint, JSON.stringify([...capabilities]), Math.max(member.draining, row.draining), memberId);
    db.query('DELETE FROM mod_cluster_nodes WHERE id = ?').run(row.id);
    const token = this.tokenOf(row.id);
    if (token === null) return;
    if (this.tokenOf(memberId) === null) setWorkerAuthToken(secretStore, memberId, token);
    deleteWorkerAuthToken(secretStore, row.id);
  }

  /** Whether an access token of that machine is stored here. */
  hasToken(nodeId: string): boolean {
    return this.tokenOf(nodeId) !== null;
  }

  /** That machine is gone from the list, and its access token, if it has one, goes with it. */
  dropToken(nodeId: string): void {
    if (this.hasToken(nodeId)) deleteWorkerAuthToken(this.port.secretStore, nodeId);
  }

  private tokenOf(nodeId: string): string | null {
    try {
      return getWorkerAuthToken(this.port.secretStore, nodeId);
    } catch {
      // One with an id that no token can be kept for has none.
      return null;
    }
  }
}

const firstPart = (name: string): string => name.split('.')[0]!;

function hostOf(address: string): string {
  try {
    return new URL(address).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function capabilitiesOf(row: WorkerRow): string[] {
  return z.array(z.string()).catch([]).parse(JSON.parse(row.capabilities_json));
}
