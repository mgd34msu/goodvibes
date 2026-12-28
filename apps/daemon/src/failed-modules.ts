import { failedModuleText, switchedOffText, type FailedModule, type ModuleManifest } from '@goodvibes/contracts';

/** The opt-in modules that are switched on and did not start, by their id, with the reason. */
export class FailedModules extends Map<string, string> {
  constructor(private readonly changed: () => void) {
    super();
  }

  override set(id: string, reason: string): this {
    super.set(id, reason);
    this.changed();
    return this;
  }

  override delete(id: string): boolean {
    const wasThere = super.delete(id);
    if (wasThere) this.changed();
    return wasThere;
  }

  list(nameOf: (id: string) => string): FailedModule[] {
    return [...this].map(([id, reason]) => ({ id, name: nameOf(id), reason }));
  }
}

const WHERE = 'You find it in the settings, under Modules.';

/** What is said to a call of `method` when it belongs to a module that doesn't run. */
export function whyMissing(
  method: string,
  modules: Iterable<{ readonly manifest: ModuleManifest }>,
  failed: ReadonlyMap<string, string>,
  isRunning: (moduleId: string) => boolean,
): string | undefined {
  for (const { manifest: { id, name, capabilities } } of modules) {
    if (!capabilities.includes(method) || isRunning(id)) continue;
    const reason = failed.get(id);
    return reason === undefined ? `${switchedOffText({ name })} ${WHERE}` : failedModuleText({ name, reason });
  }
  return undefined;
}
