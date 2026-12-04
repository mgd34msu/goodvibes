import { AutocompleteEngine as PlatformAutocomplete, type AutocompleteListSource, type AutocompleteResult as Match, type AutocompleteState as State } from '@goodvibes/engine/terminal-shell/autocomplete';
import { GOODVIBES_TUI_SURFACE_ROOT } from '../config/surface.ts';
import { COMMON_COMMAND_NAMES, type SlashCommand, type CommandRegistry } from './command-registry.ts';
export type AutocompleteResult = Match<SlashCommand>;
export type AutocompleteState = State<SlashCommand>;
export class AutocompleteEngine extends PlatformAutocomplete<SlashCommand> {
  constructor(registry: CommandRegistry, lists?: AutocompleteListSource) { super(registry, COMMON_COMMAND_NAMES, lists, GOODVIBES_TUI_SURFACE_ROOT); }
}
