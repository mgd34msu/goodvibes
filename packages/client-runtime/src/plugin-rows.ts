/** A list of plugins that is read once. After that, the service tells of each row that changes. */
import { withPluginRow } from '@goodvibes/contracts/plugin-states';

export class PluginRows<T extends { readonly id: string; readonly kind?: string | undefined }> {
  /** For each reading that isn't over, what was told since it began. */
  private readonly told = new Set<T[]>();

  tell(row: T): void {
    for (const rows of this.told) rows.push(row);
  }

  /** Reads the list. The answer can be older than what is told meanwhile, so that goes on top of it. */
  async read(ask: () => Promise<readonly T[]>): Promise<readonly T[]> {
    const meanwhile: T[] = [];
    this.told.add(meanwhile);
    try {
      const rows = await ask();
      return meanwhile.reduce(withPluginRow<T>, rows);
    } finally {
      this.told.delete(meanwhile);
    }
  }
}
