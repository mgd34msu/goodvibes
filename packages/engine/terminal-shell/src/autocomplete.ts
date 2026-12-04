import { completeArguments, type ArgumentCompletion } from './command-actions/completion.js';
import { readList, type ListRow } from './command-actions/lists.js';
import type { CommandDescription, ListName } from './command-actions/types.js';
import { isAcceptedCommandWord } from './command-registry.js';
import { TemplateManager } from '@goodvibes/engine/platform/platform/templates';
import { listAvailableSkills } from '@goodvibes/engine/platform/platform/tools';

export interface AutocompleteCommand {
  readonly name: string;
  readonly description: string;
  readonly aliases?: readonly string[] | undefined;
  /** Set on a command built with defineCommand: completion continues past its name. */
  readonly described?: CommandDescription<never> | undefined;
}
export interface AutocompleteRegistry<Command extends AutocompleteCommand> {
  fuzzyMatch(query: string): AutocompleteResult<Command>[];
  get?(name: string): Command | undefined;
}
/**
 * Where completion reads a live list (the command context) and how it says the
 * rows arrived, so the dropdown is drawn again. Without it, completion stops at
 * action words, option names and fixed choices.
 */
export interface AutocompleteListSource {
  readonly context: () => unknown;
  readonly rowsArrived: () => void;
  /** Optional product surface folder so `/skill:<name>` completion includes surface-scoped skills. */
  readonly surfaceRoot?: string | undefined;
}
/**
 * AutocompleteResult - A ranked match from the command registry.
 */
export interface AutocompleteResult<Command extends AutocompleteCommand = AutocompleteCommand> {
  command: Command;
  score: number;
}

/**
 * AutocompleteState - All state for the autocomplete dropdown.
 * When `active` is false the dropdown is hidden.
 */
export interface AutocompleteState<Command extends AutocompleteCommand = AutocompleteCommand> {
  active: boolean;
  query: string;
  results: AutocompleteResult<Command>[];
  selectedIndex: number;
  /**
   * (item 4): how many leading entries of `results` belong to the
   * curated "common" tier, only meaningful when `query === ''` (0
   * otherwise, since a typed filter searches everything and the common/rest
   * split no longer applies). The renderer uses this to draw a separator
   * before the alphabetical rest.
   */
  commonCount: number;
  /** Completion past a described command's name (actions, a blank's values, options); results are empty then. */
  argument?: ArgumentCompletion | undefined;
}

/**
 * AutocompleteEngine - Manages autocomplete state for the slash command prompt.
 *
 * Usage:
 *   - Call `update(query)` whenever the partial command text changes.
 *   - Call `moveDown()` / `moveUp()` for arrow key navigation.
 *   - Call `getSelected()` to retrieve the currently highlighted command.
 *   - Call `reset()` on Escape or after a command executes.
 */
export class AutocompleteEngine<Command extends AutocompleteCommand = AutocompleteCommand> {
  private state: AutocompleteState<Command> = {
    active: false,
    query: '',
    results: [],
    selectedIndex: 0,
    commonCount: 0,
  };

  /** Live list rows read for this dropdown, by list and earlier answers; cleared when the dropdown closes. */
  private listRows = new Map<string, readonly ListRow[] | 'reading'>();
  /** Cached dynamic prompt templates and skills for this open dropdown; cleared on reset(). */
  private dynamicEntries: readonly AutocompleteCommand[] | null = null;
  private skillEntries: readonly AutocompleteCommand[] | 'loading' | null = null;
  /** Monotonic generation incremented on reset() so stale async skill/list loads cannot overwrite newer dropdown state. */
  private loadGeneration = 0;
  /** True only after the user explicitly pressed Up/Down on the current query. */
  private userNavigated = false;

  constructor(
    private readonly registry: AutocompleteRegistry<Command>,
    private readonly commonNames: ReadonlySet<string> = new Set(),
    private readonly lists?: AutocompleteListSource | undefined,
    private readonly surfaceRoot = '',
  ) {}

  private resolveShellPaths(): { readonly workingDirectory: string; readonly homeDirectory: string } | null {
    const ctx = this.lists?.context() as
      | { readonly workspace?: { readonly shellPaths?: { readonly workingDirectory: string; readonly homeDirectory: string } | undefined } | undefined }
      | undefined;
    return ctx?.workspace?.shellPaths ?? null;
  }

  /** Read templates synchronously and trigger one async skill-index load per open dropdown. */
  private getDynamicEntries(): readonly AutocompleteCommand[] {
    const shellPaths = this.resolveShellPaths();
    if (!shellPaths) return [];
    if (this.dynamicEntries === null) {
      try {
        const templates = new TemplateManager({
          projectRoot: shellPaths.workingDirectory,
          homeDirectory: shellPaths.homeDirectory,
        });
        this.dynamicEntries = templates.list().map((entry) => ({
          name: entry.name,
          description: `Prompt template (${entry.scope})${entry.preview ? `: ${entry.preview.slice(0, 60)}` : ''}`,
        }));
      } catch {
        this.dynamicEntries = [];
      }
    }
    if (this.skillEntries === null && this.lists) {
      this.skillEntries = 'loading';
      const source = this.lists;
      const generation = this.loadGeneration;
      const surfaceRoot = this.surfaceRoot || source.surfaceRoot || '';
      void listAvailableSkills({
        workingDirectory: shellPaths.workingDirectory,
        homeDirectory: shellPaths.homeDirectory,
        ...(surfaceRoot ? { surfaceRoot } : {}),
      }).then(
        (skills) => {
          if (this.loadGeneration !== generation) return;
          this.skillEntries = skills.map((skill) => ({
            name: `skill:${skill.name}`,
            description: `Skill: ${skill.description}`,
          }));
          if (this.state.active && !this.state.argument) {
            this.update(this.state.query);
            source.rowsArrived();
          }
        },
        () => {
          if (this.loadGeneration !== generation) return;
          this.skillEntries = [];
        },
      );
    }
    const skills = Array.isArray(this.skillEntries) ? this.skillEntries : [];
    return [...this.dynamicEntries, ...skills];
  }

  /** Score dynamic templates and `/skill:<name>` entries against the typed query. */
  private matchDynamicEntries(query: string, existingNames: ReadonlySet<string>): AutocompleteResult<Command>[] {
    const entries = this.getDynamicEntries();
    if (entries.length === 0) return [];
    const lower = query.toLowerCase();
    const matched: AutocompleteResult<Command>[] = [];
    for (const entry of entries) {
      if (existingNames.has(entry.name)) continue;
      const nameLower = entry.name.toLowerCase();
      if (lower === '') {
        // Show templates and skills only once the user types at least one character (or `skill:`).
        continue;
      }
      let score = 0;
      if (nameLower === lower) score = 120;
      else if (nameLower.startsWith(lower)) score = 90;
      else if (nameLower.includes(lower)) score = 50;
      else if (entry.name.startsWith('skill:') && entry.name.slice('skill:'.length).toLowerCase().startsWith(lower)) score = 70;
      if (score > 0) {
        matched.push({ command: entry as Command, score });
      }
    }
    return matched;
  }

  /** Rows of a live list for completion: read once per open dropdown, in the background. */
  private readRows(list: ListName, earlier: Readonly<Record<string, string>>): readonly ListRow[] | undefined {
    const key = `${list}\u0000${JSON.stringify(earlier)}`;
    const held = this.listRows.get(key);
    if (held === 'reading') return undefined;
    if (held) return held;
    if (!this.lists) return [];
    const source = this.lists;
    const generation = this.loadGeneration;
    // A read lands in the map of the dropdown it was started for; once that dropdown is reset, nothing reads it.
    const rowsMap = this.listRows;
    rowsMap.set(key, 'reading');
    void readList(list, source.context(), earlier).then(
      (rows) => {
        if (this.loadGeneration !== generation || this.listRows !== rowsMap) return;
        rowsMap.set(key, rows);
      },
      () => {
        if (this.loadGeneration !== generation || this.listRows !== rowsMap) return;
        rowsMap.set(key, []);
      },
    ).then(() => {
      if (this.loadGeneration !== generation || this.listRows !== rowsMap) return;
      if (!this.state.active || !this.state.argument) return;
      this.update(this.state.query);
      source.rowsArrived();
    });
    return undefined;
  }

  /** The completion past a described command's name, or undefined. */
  private argumentCompletion(query: string): ArgumentCompletion | undefined {
    const space = query.indexOf(' ');
    if (space < 0) return undefined;
    const described = this.registry.get?.(query.slice(0, space))?.described;
    if (!described) return undefined;
    return completeArguments(described, query.slice(space + 1), (list, earlier) => this.readRows(list, earlier));
  }

  /**
   * update - Refresh the autocomplete results for the given query.
   * Activates the dropdown whenever query changes.
   */
  update(query: string): void {
    // A re-ranked list makes the old numeric index point at an unrelated command; only a repeat of the same query keeps the highlight.
    if (query !== this.state.query || !this.state.active) {
      this.state.selectedIndex = 0;
      this.userNavigated = false;
    }
    this.state.query = query;
    if (query.includes(' ')) {
      const argument = this.argumentCompletion(query);
      this.state.argument = argument;
      this.state.results = [];
      this.state.commonCount = 0;
      this.state.active = argument !== undefined;
      if (argument && this.state.selectedIndex >= argument.items.length) this.state.selectedIndex = Math.max(0, argument.items.length - 1);
      return;
    }
    this.state.argument = undefined;
    const baseResults = this.registry.fuzzyMatch(query);
    const existingNames = new Set(baseResults.map((result) => result.command.name));
    const dynamicResults = this.matchDynamicEntries(query, existingNames);
    const mergedResults = dynamicResults.length > 0
      ? [...baseResults, ...dynamicResults].sort((a, b) => b.score - a.score || a.command.name.localeCompare(b.command.name))
      : baseResults;
    this.state.results = mergedResults;
    this.state.active = true;
    // fuzzyMatch('') sorts the curated common tier first (score 2),
    // then the alphabetical rest (score 1), both tiers alphabetical within
    // themselves. Count the leading common run to tell the renderer where to
    // draw the separator. A non-empty query means every command was scored on
    // its actual match quality, not tier, so the common/rest split does not
    // apply, the resulting 0 is not a real answer to "how many are common"
    // and is unused because renderAutocompleteOverlay itself gates on the
    // query string too, but zeroing here keeps the field internally honest.
    let commonCount = 0;
    if (query === '') {
      for (const result of this.state.results) {
        if (!this.commonNames.has(result.command.name)) break;
        commonCount++;
      }
    }
    this.state.commonCount = commonCount;
    // Clamp selection to new result count
    if (this.state.selectedIndex >= this.state.results.length) {
      this.state.selectedIndex = Math.max(0, this.state.results.length - 1);
    }
    // An accepted word typed exactly (`/exit`) is what Enter runs: no fuzzy match is
    // highlighted over it, unless a command or alias has that very name.
    const exact = this.state.results.some(({ command }) => command.name === query || command.aliases?.includes(query) === true);
    if (isAcceptedCommandWord(query) && !exact) this.state.selectedIndex = -1;
    // An unlisted command typed in full (`/memory`) is never offered, and nothing offered is highlighted over it:
    // Enter runs the line as typed.
    if (!exact && query !== '' && this.registry.get?.(query) !== undefined) this.state.selectedIndex = -1;
    // Never silently hijack a typed template/skill name (e.g. `/my-tpl` or `/skill:foo`) with an unrelated
    // subsequence fuzzy match when the user has not explicitly arrowed to it.
    if (!exact && !this.userNavigated && query !== '' && this.state.selectedIndex >= 0) {
      const top = this.state.results[this.state.selectedIndex]?.command;
      const lowerQuery = query.toLowerCase();
      const isPrefix = top !== undefined && (
        top.name.toLowerCase().startsWith(lowerQuery)
        || (top.aliases?.some((alias) => alias.toLowerCase().startsWith(lowerQuery)) ?? false)
      );
      if (!isPrefix) this.state.selectedIndex = -1;
    }
  }

  /** Move selection down one item (wraps around). */
  moveDown(): void {
    const count = this.state.argument?.items.length ?? this.state.results.length;
    if (count === 0) return;
    this.userNavigated = true;
    this.state.selectedIndex = (this.state.selectedIndex + 1) % count;
  }

  /** Move selection up one item (wraps around). */
  moveUp(): void {
    const count = this.state.argument?.items.length ?? this.state.results.length;
    if (count === 0) return;
    this.userNavigated = true;
    this.state.selectedIndex = (Math.max(0, this.state.selectedIndex) - 1 + count) % count;
  }

  /**
   * The composer line with the highlighted argument completion put in place of
   * the word being typed, or undefined when the dropdown lists commands.
   */
  completeArgument(prompt: string): string | undefined {
    const argument = this.state.argument;
    const item = argument?.items[this.state.selectedIndex];
    if (!argument || !item) return undefined;
    const value = /\s/.test(item.value) ? JSON.stringify(item.value) : item.value;
    return `${prompt.slice(0, prompt.length - argument.partial.length)}${value} `;
  }

  /** Return the currently selected command, if any. */
  getSelected(): Command | undefined {
    const { results, selectedIndex } = this.state;
    return results[selectedIndex]?.command;
  }

  /** Reset autocomplete to inactive state. */
  reset(): void {
    this.loadGeneration += 1;
    this.listRows = new Map();
    this.dynamicEntries = null;
    this.skillEntries = null;
    this.userNavigated = false;
    this.state = {
      active: false,
      query: '',
      results: [],
      selectedIndex: 0,
      commonCount: 0,
    };
  }

  /** Read-only snapshot of current state. */
  getState(): Readonly<AutocompleteState<Command>> {
    return this.state;
  }

  /**
   * isActive - True when the dropdown should be shown.
   */
  get isActive(): boolean {
    if (this.state.argument) return this.state.active && (this.state.argument.items.length > 0 || this.state.argument.pending === true);
    return this.state.active && this.state.results.length > 0;
  }
}
