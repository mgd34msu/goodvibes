/** Where the assistant works, as long as no group of machines says it. */
import type { AssistantMachines } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

/** On its own this machine is where the assistant works, always, and the projects are those that are here. */
export function onlyThisMachine(sink: EventSink, computer: string): AssistantMachines {
  const nodeId = sink.serviceId ?? 'here';
  const nothing = (): void => {};
  return {
    isHere: () => true,
    where: () => undefined,
    onMove: () => nothing,
    passOn: () => Promise.reject(new Error('The assistant works on this computer.')),
    projects: () => Promise.resolve(sink.listProjects().map(({ id, name }) => ({
      key: id,
      name,
      machines: [{ nodeId, name: computer, isThisOne: true, isOn: true, projectId: id }],
    }))),
    wake: (id) => Promise.resolve(id === nodeId ? { is: 'on' } : { is: 'unreachable', why: 'This computer is in no group with others.' }),
    onMachineBack: () => nothing,
  };
}
