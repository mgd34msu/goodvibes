/**
 * What the machines of a group are called: as the person has named them, else after the computer. Never are two of them
 * called the same: of several computers with one host name all but the first get a number, which stays with them.
 */
import { ownNames, withoutNumber } from '@goodvibes/contracts';
import type { ClusterMemberView } from './mesh-types.ts';

export const MAX_MACHINE_NAME_CHARS = 64;

/** Among the settings the machines of the group share. */
export const machineNamePath = (nodeId: string): string => `machines.${nodeId}.name`;

/** A name the person has given a machine. */
export interface GivenName {
  readonly name: string;
  readonly givenAt: number;
}

/** A machine that was let in by an older GoodVibes is called after its computer there. */
export const hostNameIn = (state: Readonly<Record<string, unknown>>): string | undefined =>
  [state['hostName'], state['label']].find((name): name is string => typeof name === 'string');

/** These machines by their names. One that is no longer in the group may be called like one that is. */
export function withOwnNames(members: readonly ClusterMemberView[], givenTo: (nodeId: string) => GivenName | undefined): ClusterMemberView[] {
  const named = members.map((member) => {
    const given = givenTo(member.nodeId);
    return { ...member, label: given?.name ?? member.label, givenAt: given?.givenAt ?? 0 };
  });
  // Of two that were named the same on two machines at once, the one named last keeps the name on all of them.
  const current = named.filter(({ revoked }) => !revoked).sort((one, other) => other.givenAt - one.givenAt);
  const own = ownNames(current.map(({ label }) => label));
  const names = new Map(current.map(({ nodeId }, index) => [nodeId, own[index]]));
  return named.map(({ givenAt: _, ...member }) => ({ ...member, label: names.get(member.nodeId) ?? member.label }));
}

/** Whether a machine was called after a host name, with a number or without. */
export const isCalledAfter = (hostName: string, name: string): boolean => name === hostName || withoutNumber(name) === hostName;
