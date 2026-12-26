import type { FailedModule } from '@goodvibes/contracts';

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
