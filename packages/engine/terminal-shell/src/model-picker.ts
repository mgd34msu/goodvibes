import type { ModelDefinition, FavoritesStore, BenchmarkStore, ProviderRegistry, CatalogTextWork } from '@goodvibes/engine/platform/platform/providers';
import { catalogTextWork, compositeScore, EFFORT_DESCRIPTIONS, recommendModels } from '@goodvibes/engine/platform/platform/providers';
import {
  effortPresentationForModel,
  toEffortModel,
  type EffortPresentation,
} from '@goodvibes/engine/platform/platform/providers/reasoning-effort-surface';
import {
  beginModelPickerCatalogLoad,
  isModelPickerCatalogCurrent,
  fillModelPickerCatalog,
  type ModelPickerCatalogFill as PlatformCatalogFill,
} from './model-picker-catalog.js';
import type {
  BenchmarkSort,
  CapabilityFilter,
  CategoryFilter,
  EmbeddingProviderPickerEntry,
  FilteredModelsCache,
  FilteredProvidersCache,
  GroupByMode,
  ModelItemsCache,
  ModelPickerChoice,
  ModelPickerFocusRegion,
  ModelPickerTarget,
  ModelPickerTargetInfo,
  PickerItem,
  PickerMode,
  ProviderItemsCache,
} from './model-picker-types.js';
import { groupProviders } from './model-picker-provider-filter.js';
import { buildFilteredModels, buildFilteredProviders, setKey } from './model-picker-filter.js';
import { buildModelItems, buildProviderItems, buildEffortItems, getModelGroupKey, RECOMMENDED_GROUP } from './model-picker-items.js';
export type ModelPickerCatalogFill = PlatformCatalogFill<ModelPickerTargetInfo>;
/** The group, listed last, of models the catalog does not describe: they are offered, not hidden, and marked. */
export const UNKNOWN_KIND_GROUP = 'Not described by the catalog';
export interface ModelPickerPresentation {
  readonly searchFocusedOnOpen: boolean;
  readonly resetAvailabilityOnOpen: boolean;
  readonly effortStyle: 'choices' | 'descriptions';
}
export class ModelPickerModal {
  constructor(
    private readonly favoritesStore: Pick<FavoritesStore, 'getRecentModels'>,
    private readonly benchmarkStore: Pick<BenchmarkStore, 'getBenchmarks'>,
    private readonly providerRegistry: Pick<ProviderRegistry, 'getSyntheticModelInfoFromCatalog'> &
      Partial<Pick<ProviderRegistry, 'getSyntheticCanonicalModels' | 'modelListReading'>>,
    private readonly presentation: ModelPickerPresentation = {
      searchFocusedOnOpen: true,
      resetAvailabilityOnOpen: true,
      effortStyle: 'choices',
    },
  ) {}

  public active = false;
  /**
   * Told once how the current picker session ended: true when it committed a
   * main-model selection and that selection was applied, false when it closed
   * or was opened again without one.
   */
  private sessionEnded: ((chosen: boolean) => void) | null = null;
  /** Hear how the picker session just opened ends (see sessionEnded). */
  onSessionEnded(listener: (chosen: boolean) => void): void {
    this.sessionEnded = listener;
  }
  /**
   * The commit route takes the session's listener before it closes the picker,
   * so the close does not report the session abandoned; it reports the outcome
   * itself once the selection has been applied.
   */
  takeSessionEnded(): ((chosen: boolean) => void) | null {
    const listener = this.sessionEnded;
    this.sessionEnded = null;
    return listener;
  }
  private endSessionUnchosen(): void {
    this.takeSessionEnded()?.(false);
  }
  public mode: PickerMode = 'model';
  /** Which config target this picker session will write to on commit. */
  public target: ModelPickerTarget = 'main';
  public focusRegion: ModelPickerFocusRegion = 'items';
  public targetInfos: ModelPickerTargetInfo[] = [];
  public targetIndex = 0;
  public searchFocused = false;
  /**
   * The levels Esc returns through, innermost last: providers -> models ->
   * effort leaves ['provider', 'model'], so each Esc pops exactly one level.
   */
  private readonly backStack: PickerMode[] = [];
  /** The level Esc returns to, or null at the top. Reading only looks at the stack; assigning replaces it with that single level. */
  get previousMode(): PickerMode | null {
    return this.backStack[this.backStack.length - 1] ?? null;
  }
  set previousMode(mode: PickerMode | null) {
    this.backStack.length = 0;
    if (mode !== null) this.backStack.push(mode);
  }
  /** Enter a deeper level: remember the current one so Esc can return to it. */
  private pushLevel(): void {
    this.backStack.push(this.mode);
  }
  /**
   * Leave the current level for the one it was entered from. Returns that
   * level, or null (changing nothing) when this is the top level. Leaving the
   * effort or context-cap level drops what it was holding.
   */
  popLevel(): PickerMode | null {
    const back = this.backStack.pop();
    if (back === undefined) return null;
    if (this.mode === 'contextCap') {
      this.contextCapPendingModel = null;
      this.contextCapQuery = '';
    } else {
      if (this.mode === 'effort') {
        this.pendingModel = null;
        this.effortPresentation = null;
      }
      this.selectedIndex = 0;
    }
    this.mode = back;
    return back;
  }
  public selectedIndex = 0;
  /** Scroll offset for the visible item window (tracks first visible item index). */
  public scrollOffset = 0;
  public models: ModelDefinition[] = [];
  public providers: string[] = [];
  /** Levels the model chosen in model-mode actually offers (see showEffortPicker). */
  public effortLevels: string[] = [];
  /**
   * How to present those levels honestly: the spec kind decides the headline
   * (named levels vs a token budget vs an on/off toggle), and a best-guess
   * spec carries a caveat. Null outside effort mode.
   */
  public effortPresentation: EffortPresentation | null = null;
  public effortDetails: ReadonlyMap<string, string> = new Map();
  /** Entries for PickerMode 'embeddingProvider', the 'embeddings' target's own tiny item list. */
  public embeddingProviders: EmbeddingProviderPickerEntry[] = [];
  /** Mode to restore when navigating the targets rail away from 'embeddings'. */
  private nonEmbeddingMode: PickerMode = 'model';
  /** The model chosen in model-mode, awaiting effort selection. */
  public pendingModel: ModelDefinition | null = null;
  /** The model awaiting context cap input (contextCap mode). */
  public contextCapPendingModel: ModelDefinition | null = null;
  /** Current input string in contextCap mode. */
  public contextCapQuery = '';
  /** Validation error from the last context cap commit (e.g. out-of-range value); null when no error. */
  public contextCapError: string | null = null;

  // ── Search / filter ─────────────────────────────────────────────────────────────────────────────
  /** Current search query string (empty = no filter). */
  public query = '';
  /** Active pricing tier filter. */
  public categoryFilter: CategoryFilter = 'all';
  /** Active capability filter. */
  public capabilityFilter: CapabilityFilter = 'none';
  /** When true, only show models from providers with a configured API key. */
  public availableOnly = true;
  /** Set of provider names that have a configured key (used for availableOnly filter). */
  public configuredProviders: Set<string> = new Set();
  /** How each provider is configured, drives badge display in provider mode. */
  public configuredViaMap: Map<string, 'env' | 'secrets' | 'subscription' | 'anonymous'> = new Map();
  /** Providers the registry could not reach, with the reason; set when the picker opens. */
  public unreachableProviders: ReadonlyMap<string, string> = new Map();
  /** IDs of pinned/favorite models, shown at top of list. */
  public pinnedIds: Set<string> = new Set();
  /** Counts local pin flips, so a slow load of the stored pins can tell it is out of date. */
  public pinEdits = 0;
  /** Registry keys of recently used models, shown after pinned, before the rest. */
  public recentIds: string[] = [];
  /** Benchmark score sort order. */
  public benchmarkSort: BenchmarkSort = 'none';
  /** Current group-by mode. */
  public groupBy: GroupByMode = 'provider';

  /**
   * True from the moment the picker opens on its cached catalog until the
   * slower reads (credential sources, embedding providers, the live model
   * lists) land through fillCatalog. The list shows a muted "loading catalog…"
   * row meanwhile; the picker is usable the whole time.
   */
  public catalogLoading = false;
  public catalogTicket = 0;
  /** When this picker read the providers' model lists again (on open; past each stored list when it opened empty). */
  public listsReadAt: number | null = null;

  private filteredModelsCache: FilteredModelsCache | null = null;
  private filteredProvidersCache: FilteredProvidersCache | null = null;
  private modelItemsCache: ModelItemsCache | null = null;
  private providerItemsCache: ProviderItemsCache | null = null;

  setTargetInfos(infos: ModelPickerTargetInfo[]): void {
    this.targetInfos = infos;
    const idx = infos.findIndex((entry) => entry.target === this.target);
    this.targetIndex = idx >= 0 ? idx : 0;
  }

  getSelectedTargetInfo(): ModelPickerTargetInfo | null {
    return this.targetInfos[this.targetIndex] ?? null;
  }

  focusTargets(): void {
    this.focusRegion = 'targets';
    this.searchFocused = false;
  }

  focusItems(): void {
    this.focusRegion = 'items';
  }

  moveTarget(delta: number): void {
    if (this.targetInfos.length === 0) return;
    const nextIndex = (this.targetIndex + delta + this.targetInfos.length) % this.targetInfos.length;
    this.setTarget(this.targetInfos[nextIndex]!.target);
  }

  /** The list mode a target has of its own (it is not chosen from the model catalog), or null. */
  private ownListMode(target: ModelPickerTarget): PickerMode | null {
    if (target === 'embeddings') return 'embeddingProvider';
    return this.targetInfos.find((entry) => entry.target === target)?.choices ? 'choice' : null;
  }

  setTarget(target: ModelPickerTarget): void {
    this.target = target;
    const idx = this.targetInfos.findIndex((entry) => entry.target === target);
    this.targetIndex = idx >= 0 ? idx : this.targetIndex;
    // The 'embeddings' and 'decision' targets route through their own small
    // item lists (embedding providers and decision models are not
    // ModelDefinition-shaped) rather than whatever model mode the picker
    // session was already in. Remember the mode we came from so tabbing back
    // to a model target restores it.
    const own = this.ownListMode(target);
    const inOwnList = this.mode === 'embeddingProvider' || this.mode === 'choice';
    if (own !== null) {
      if (!inOwnList) this.nonEmbeddingMode = this.mode;
      if (this.mode !== own) this.selectedIndex = 0;
      this.mode = own;
    } else if (inOwnList) {
      this.mode = this.nonEmbeddingMode;
    }
    this.alignSelectionToTarget();
  }

  alignSelectionToTarget(): void {
    const info = this.getSelectedTargetInfo();
    if (!info) return;
    if (this.mode === 'provider') {
      const providers = this.getFilteredProviders();
      const providerIdx = providers.findIndex((provider) => provider === info.provider);
      this.selectedIndex = providerIdx >= 0 ? providerIdx : 0;
      this.scrollOffset = 0;
      this._scrollToSelection(20);
      return;
    }
    if (this.mode === 'model') {
      const models = this.getFilteredModels();
      const modelIdx = models.findIndex((model) => model.registryKey === info.model || model.id === info.model);
      this.selectedIndex = modelIdx >= 0 ? modelIdx : 0;
      this.scrollOffset = 0;
      this._scrollToSelection(20);
      return;
    }
    if (this.mode === 'embeddingProvider') {
      const providerIdx = this.embeddingProviders.findIndex((provider) => provider.id === info.provider);
      this.selectedIndex = providerIdx >= 0 ? providerIdx : 0;
      this.scrollOffset = 0;
      this._scrollToSelection(20);
      return;
    }
    if (this.mode === 'choice') {
      const choiceIdx = info.choices?.findIndex((choice) => choice.current) ?? -1;
      this.selectedIndex = choiceIdx >= 0 ? choiceIdx : 0;
      this.scrollOffset = 0;
      this._scrollToSelection(20);
    }
  }

  /** The entries of the selected target's own list (PickerMode 'choice'). */
  getChoices(): readonly ModelPickerChoice[] {
    return this.getSelectedTargetInfo()?.choices ?? [];
  }

  /** The highlighted entry of the selected target's own list, or null outside 'choice' mode. */
  getSelectedChoice(): ModelPickerChoice | null {
    if (this.mode !== 'choice') return null;
    return this.getChoices()[this.selectedIndex] ?? null;
  }

  // ── Category filter cycling ───────────────────────────────────────────────────
  private static readonly CATEGORY_CYCLE = ['all', 'free', 'paid', 'subscription'] as const satisfies readonly CategoryFilter[];
  /** Cycle to next pricing tier filter. */
  cycleCategory(): void {
    const idx = ModelPickerModal.CATEGORY_CYCLE.indexOf(this.categoryFilter);
    this.categoryFilter = ModelPickerModal.CATEGORY_CYCLE[(idx + 1) % ModelPickerModal.CATEGORY_CYCLE.length] ?? ModelPickerModal.CATEGORY_CYCLE[0];
    this.clearFilteredCaches();
    this._clampSelection();
  }

  // ── Group-by cycling ────────────────────────────────────────────────────────────────
  private static readonly GROUP_BY_CYCLE = ['provider', 'family', 'pricingTier', 'qualityTier'] as const satisfies readonly GroupByMode[];
  /** Cycle to next group-by mode. */
  cycleGroupBy(): void {
    const idx = ModelPickerModal.GROUP_BY_CYCLE.indexOf(this.groupBy);
    this.groupBy = ModelPickerModal.GROUP_BY_CYCLE[(idx + 1) % ModelPickerModal.GROUP_BY_CYCLE.length] ?? ModelPickerModal.GROUP_BY_CYCLE[0];
    this.clearFilteredCaches();
    this._clampSelection();
  }

  // ── Benchmark sort cycling ───────────────────────────────────────────────────────────────
  private static readonly BENCHMARK_SORT_CYCLE = ['none', 'composite', 'swe', 'gpqa'] as const satisfies readonly BenchmarkSort[];
  /** Cycle to next benchmark sort order. */
  cycleBenchmarkSort(): void {
    const idx = ModelPickerModal.BENCHMARK_SORT_CYCLE.indexOf(this.benchmarkSort);
    this.benchmarkSort = ModelPickerModal.BENCHMARK_SORT_CYCLE[(idx + 1) % ModelPickerModal.BENCHMARK_SORT_CYCLE.length] ?? ModelPickerModal.BENCHMARK_SORT_CYCLE[0];
    this.clearFilteredCaches();
    this._clampSelection();
  }

  /**
   * Return true when a model is from a custom or discovered (local) provider.
   * Local models have `contextWindowProvenance` set; catalog cloud models do not.
   */
  isLocalModel(model: ModelDefinition): boolean {
    return model.contextWindowProvenance !== undefined;
  }

  /** Enter context window cap input mode for a local model. */
  enterContextCapMode(model: ModelDefinition): void {
    this.pushLevel();
    this.contextCapPendingModel = model;
    this.contextCapQuery = '';
    this.contextCapError = null;
    this.mode = 'contextCap';
  }

  /** Append a character to the context cap query. */
  appendContextCapChar(ch: string): void {
    // Only allow digits; limit to 9 characters (max representable: 999_999_999)
    if (this.contextCapQuery.length >= 9) return;
    if (/^[0-9]$/.test(ch)) {
      this.contextCapQuery += ch;
    }
  }

  /** Delete the last character from the context cap query. */
  deleteContextCapChar(): void {
    if (this.contextCapQuery.length > 0) {
      this.contextCapQuery = this.contextCapQuery.slice(0, -1);
    }
  }

  /**
   * Open showing all models, entry point for /model.
   *
   * Search starts FOCUSED. A live tmux repro showed the actual
   * friction wasn't the filter itself (it already works, fuzzy multi-word
   * substring over id/displayName/provider) but that with search unfocused by
   * default, typing a search term went character-by-character into single-key
   * shortcuts instead (g=group, c=capability, a=available-only, b=benchmark),
   * e.g. typing "claude" silently cycled the capability filter (on 'c') and
   * toggled available-only off (on 'a') while the visible list never
   * filtered, with no error and no indication anything happened. Reaching
   * search required already knowing to press '/' or Up at the top row.
   * Starting focused makes "just start typing" work the way every other
   * picker in this codebase (and everywhere else) already behaves; Down
   * still blurs search into list navigation (see handleModelPickerToken).
   */
  openAllModels(models: ModelDefinition[], currentModelId: string): void {
    this.endSessionUnchosen();
    this.models = models;
    this.backStack.length = 0;
    this.mode = 'model';
    this.active = true;
    this.pendingModel = null;
    this.focusRegion = 'items';
    this.searchFocused = false;
    if (this.presentation.searchFocusedOnOpen) this.focusSearch();
    this.query = '';
    this.categoryFilter = 'all';
    this.capabilityFilter = 'none';
    if (this.presentation.resetAvailabilityOnOpen) this.availableOnly = true;
    const filtered = this.getFilteredModels();
    // The session names its model by registry key (`provider:id`); a bare id is
    // ambiguous across providers and only stands in when no key matches.
    let idx = filtered.findIndex((m) => m.registryKey === currentModelId);
    if (idx < 0 && !currentModelId.includes(':')) idx = filtered.findIndex((m) => m.id === currentModelId);
    this.selectedIndex = idx >= 0 ? idx : 0;
    this.scrollOffset = 0;
    // Opened on a target with a list of its own (the decision model): show that list.
    if (this.ownListMode(this.target) !== null) this.setTarget(this.target);
  }

  /** Open showing providers first, entry point for /provider. Search starts focused, see openAllModels(). */
  openProviders(providers: string[], currentProvider: string): void {
    this.endSessionUnchosen();
    this.backStack.length = 0;
    this.providers = providers;
    this.mode = 'provider';
    this.active = true;
    this.pendingModel = null;
    this.focusRegion = 'items';
    this.searchFocused = false;
    if (this.presentation.searchFocusedOnOpen) this.focusSearch();
    this.query = '';
    this.categoryFilter = 'all';
    this.capabilityFilter = 'none';
    const filtered = this.getFilteredProviders();
    const currentIndex = filtered.findIndex((provider) => provider === currentProvider);
    this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
    this.scrollOffset = 0;
    if (this.ownListMode(this.target) !== null) this.setTarget(this.target);
  }

  /**
   * Open the embedding-provider list, entry point for the 'embeddings' target.
   * Deliberately NOT routed through openAllModels (ModelDefinition-shaped) or
   * openProviders (LLM-provider label resolution), embedding providers are a
   * flat {id, label, dimensions, configured} list with no model concept, and
   * reusing either existing opener would mislabel or drop unrecognized ids.
   */
  openEmbeddingProviders(providers: EmbeddingProviderPickerEntry[], currentId: string): void {
    this.endSessionUnchosen();
    this.backStack.length = 0;
    this.embeddingProviders = providers;
    this.mode = 'embeddingProvider';
    this.active = true;
    this.pendingModel = null;
    this.focusRegion = 'items';
    this.searchFocused = false;
    this.query = '';
    const idx = providers.findIndex((provider) => provider.id === currentId);
    this.selectedIndex = idx >= 0 ? idx : 0;
    this.scrollOffset = 0;
  }

  /** Transition to model list filtered by provider (called from provider mode Enter). */
  showModelsForProvider(models: ModelDefinition[], _provider: string): void {
    this.pushLevel();
    this.models = models;
    this.mode = 'model';
    this.searchFocused = false;
    this.query = '';
    this.categoryFilter = 'all';
    this.capabilityFilter = 'none';
    // User explicitly chose this provider, disable availability filter so synthetic
    // models (which have no real API key) are not filtered out.
    this.availableOnly = false;
    this.selectedIndex = 0;
    this.scrollOffset = 0;
  }

  /** Transition to effort picker after model is chosen. */
  showEffortPicker(model: ModelDefinition, currentEffort: string): void {
    this.pushLevel();
    this.pendingModel = model;
    this.searchFocused = false;
    // Only this model's real levels: the picker used to read a raw list off
    // the definition, which was the same four values for every model.
    const presentation = effortPresentationForModel(toEffortModel(model));
    this.effortPresentation = presentation;
    this.effortDetails = new Map(presentation.choices.map((choice) => [choice.level, choice.description]));
    this.effortLevels = presentation.choices.map((choice) => choice.level);
    this.mode = 'effort';
    const idx = this.effortLevels.indexOf(currentEffort);
    this.selectedIndex = idx >= 0 ? idx : 0;
    this.scrollOffset = 0;
  }

  /** Whether an asynchronous catalog completion still belongs to this open. */
  isCatalogLoadCurrent(ticket: number): boolean {
    return isModelPickerCatalogCurrent(this, ticket);
  }

  /** Mark the catalog as loading; the returned ticket lets fillCatalog drop a load that a close or a newer open overtook. */
  beginCatalogLoad(): number {
    return beginModelPickerCatalogLoad(this);
  }

  /**
   * Land catalog data that finished loading after the picker opened. The
   * query, filters and the selected row (matched by id) stay as they are.
   * Returns false, changing nothing, when the picker closed or a newer load
   * started since `ticket` was issued.
   */
  fillCatalog(ticket: number, fill: ModelPickerCatalogFill, done = true): boolean {
    return fillModelPickerCatalog(this, ticket, fill, () => this.clearCaches(), done);
  }

  /** Close the picker entirely. */
  close(): void {
    this.catalogLoading = false;
    this.catalogTicket++;
    this.listsReadAt = null;
    this.active = false;
    this.backStack.length = 0;
    this.mode = 'model';
    this.target = 'main';
    this.focusRegion = 'items';
    this.targetInfos = [];
    this.targetIndex = 0;
    this.models = [];
    this.providers = [];
    this.embeddingProviders = [];
    this.nonEmbeddingMode = 'model';
    this.pendingModel = null;
    this.effortPresentation = null;
    this.effortDetails = new Map();
    this.contextCapPendingModel = null;
    this.contextCapQuery = '';
    this.contextCapError = null;
    this.searchFocused = false;
    this.selectedIndex = 0;
    this.scrollOffset = 0;
    this.query = '';
    this.categoryFilter = 'all';
    this.capabilityFilter = 'none';
    this.clearCaches();
    this.endSessionUnchosen();
  }

  // ── Search helpers ─────────────────────────────────────────────────────────────────────

  /** Composite benchmark score (0..1) for a model, or null when there is no benchmark data. */
  benchmarkScore(model: ModelDefinition): number | null {
    const record = this.benchmarkStore.getBenchmarks(model.id) ?? this.benchmarkStore.getBenchmarks(model.displayName);
    return record ? compositeScore(record.benchmarks) : null;
  }

  /** How a provider's model list stands now (when it was read, from where), when the registry can say. */
  listReading(provider: string): ReturnType<ProviderRegistry['modelListReading']> | undefined {
    return this.providerRegistry.modelListReading?.(provider);
  }

  /** Whether a model is pinned (pins may be recorded by id or registry key). */
  isPinned(model: ModelDefinition): boolean {
    return this.pinnedIds.has(model.id) || this.pinnedIds.has(model.registryKey);
  }

  /** Flip a model's pin locally (the caller persists it); returns the new state. */
  togglePinnedLocal(model: ModelDefinition): boolean {
    const pinned = this.isPinned(model);
    const next = new Set(this.pinnedIds);
    next.delete(model.id);
    next.delete(model.registryKey);
    if (!pinned) next.add(model.registryKey);
    this.pinnedIds = next;
    this.pinEdits += 1;
    this.clearCaches();
    return !pinned;
  }

  /** Append a character to the search query and clamp selectedIndex. */
  appendChar(ch: string): void {
    this.query += ch;
    this.clearFilteredCaches();
    this._clampSelection();
  }

  /** Delete the last character from the search query and clamp selectedIndex. */
  deleteChar(): void {
    if (this.query.length > 0) {
      this.query = this.query.slice(0, -1);
      this.clearFilteredCaches();
      this._clampSelection();
    }
  }

  /** Clear the search query and clamp selectedIndex. */
  clearQuery(): void {
    this.query = '';
    this.clearFilteredCaches();
    this._clampSelection();
  }

  canFocusSearch(): boolean {
    return this.mode === 'model' || this.mode === 'provider';
  }

  focusSearch(): void {
    if (this.canFocusSearch()) this.searchFocused = true;
  }

  blurSearch(): void {
    this.searchFocused = false;
  }

  /** Set category filter and clamp selectedIndex. */
  setCategoryFilter(filter: CategoryFilter): void {
    this.categoryFilter = filter;
    this.clearFilteredCaches();
    this._clampSelection();
  }

  /** Set capability filter and clamp selectedIndex. */
  setCapabilityFilter(filter: CapabilityFilter): void {
    this.capabilityFilter = filter;
    this.clearFilteredCaches();
    this._clampSelection();
  }

  /** Toggle the available-only filter. */
  toggleAvailableOnly(): void {
    this.availableOnly = !this.availableOnly;
    this.clearFilteredCaches();
    this._clampSelection();
  }

  /**
   * Split providers into two ordered groups: Popular, All.
   * Each group is alphabetized. Popular contains providers in POPULAR_PROVIDERS;
   * All contains the rest. Configuration status is shown via checkmarks in the
   * renderer and does not affect grouping.
   */
  getGroupedProviders(): { popular: string[]; all: string[] } {
    return groupProviders(this.providers);
  }

  /** Return providers matching the current query (case-insensitive substring), in grouped order. */
  getFilteredProviders(): string[] {
    const { result, cache } = buildFilteredProviders(this.providers, this.query, this.filteredProvidersCache);
    this.filteredProvidersCache = cache;
    return result;
  }

  /** Return models matching all current filters, sorted per benchmarkSort. */
  getFilteredModels(): ModelDefinition[] {
    const previous = this.filteredModelsCache;
    const { result, cache } = buildFilteredModels(
      {
        models: this.models,
        configuredProviders: this.configuredProviders,
        pinnedIds: this.pinnedIds,
        recentIds: this.recentIds,
        query: this.query,
        categoryFilter: this.categoryFilter,
        capabilityFilter: this.capabilityFilter,
        availableOnly: this.availableOnly,
        benchmarkSort: this.benchmarkSort,
        groupBy: this.groupBy,
        benchmarkStore: this.benchmarkStore,
        providerRegistry: this.providerRegistry,
        textWork: (model) => this.textWork(model),
        recommended: new Set(this.recommendedModels().keys()),
      },
      this.filteredModelsCache,
    );
    this.filteredModelsCache = cache;
    if (cache !== previous) this.modelItemsCache = null;
    return result;
  }

  /**
   * Load recently used model IDs from favorites and cache them in recentIds.
   * Call this when opening the picker to ensure recent models appear near the top.
   */
  async loadRecentModels(n = 10): Promise<void> {
    const recent = await this.favoritesStore.getRecentModels(n);
    this.keepingSelection(() => { this.recentIds = recent; });
  }

  /**
   * Apply a change that reorders the model list (recent or pinned models
   * arriving) with the highlight kept on the same model, by its provider and
   * id: two providers may serve models of one id, and a reorder never moves
   * the highlight onto another model under the person's cursor.
   */
  keepingSelection(change: () => void): void {
    const before = this.mode === 'model' ? this.getFilteredModels()[this.selectedIndex]?.registryKey ?? null : null;
    change();
    this.clearFilteredCaches();
    if (before === null) return;
    const index = this.getFilteredModels().findIndex((model) => model.registryKey === before);
    if (index >= 0) this.selectedIndex = index;
  }

  /**
   * Return the group key for a model under the current groupBy mode.
   * Used for inserting group headers in getItems().
   *
   * For synthetic provider models with groupBy 'provider', returns sub-group keys:
   * - 'Top Models'  , benchmark composite score ≥ 0.65 (A-tier or S-tier)
   * - 'All Synthetic', remaining synthetic models
   */
  getModelGroupKey(model: ModelDefinition): string {
    if (this.recommendedWhy(model) !== undefined) return RECOMMENDED_GROUP;
    if (this.textWork(model) === 'unknown') return UNKNOWN_KIND_GROUP;
    return getModelGroupKey(model, this.groupBy, this.providerRegistry, this.benchmarkStore);
  }

  private recommendedCache: { readonly models: ModelDefinition[]; readonly key: string; readonly why: ReadonlyMap<string, string> } | null = null;

  /**
   * The recommended short list (recommendModels) among the connected providers'
   * models, by registry key, without the pinned and recent ones (they are listed
   * above it); empty while a benchmark sort orders the list.
   */
  recommendedModels(): ReadonlyMap<string, string> {
    if (this.benchmarkSort !== 'none') return new Map();
    const key = `${setKey(this.configuredProviders)}|${setKey(this.pinnedIds)}|${this.recentIds.join(',')}`;
    if (this.recommendedCache?.models === this.models && this.recommendedCache.key === key) return this.recommendedCache.why;
    const all = recommendModels(this.models.filter((model) => this.configuredProviders.has(model.provider)));
    const why = new Map([...all].filter(([registryKey]) => {
      const model = this.models.find((candidate) => candidate.registryKey === registryKey);
      return model !== undefined && !this.pinnedIds.has(registryKey) && !this.pinnedIds.has(model.id) && !this.recentIds.includes(registryKey);
    }));
    this.recommendedCache = { models: this.models, key, why };
    return why;
  }

  /** Why this model is on the recommended short list, or undefined when it is not. */
  recommendedWhy(model: ModelDefinition): string | undefined {
    return this.recommendedModels().get(model.registryKey);
  }

  private readonly textWorkCache = new WeakMap<ModelDefinition, CatalogTextWork>();

  /**
   * Whether the catalog says this model reads and writes text, the work every
   * model target here gives it (CatalogTextWork). A synthetic model answers for
   * the backends it fails over between. Read once per model object: a catalog
   * refresh builds new model objects.
   */
  textWork(model: ModelDefinition): CatalogTextWork {
    const cached = this.textWorkCache.get(model);
    if (cached !== undefined) return cached;
    let work: CatalogTextWork;
    if (model.provider === 'synthetic') {
      const answers = new Set((this.getSyntheticChain(model.id) ?? []).map((backend) => catalogTextWork(backend.provider, backend.model)));
      answers.delete('unknown');
      work = answers.size === 1 ? [...answers][0]! : 'unknown';
    } else {
      work = catalogTextWork(model.provider, model.id);
    }
    this.textWorkCache.set(model, work);
    return work;
  }

  /** Get the items for the current mode as a unified list. */
  getItems(): PickerItem[] {
    if (this.mode === 'model') {
      const filtered = this.getFilteredModels();
      const { result, cache } = buildModelItems(
        filtered,
        this.pinnedIds,
        this.groupBy,
        this.providerRegistry,
        this.benchmarkStore,
        this.modelItemsCache,
        this.recommendedModels(),
      );
      this.modelItemsCache = cache;
      return result;
    }
    if (this.mode === 'provider') {
      const filteredProviders = this.getFilteredProviders();
      const { result, cache } = buildProviderItems(
        filteredProviders,
        this.configuredProviders,
        this.configuredViaMap,
        this.providerItemsCache,
      );
      this.providerItemsCache = cache;
      return result;
    }
    if (this.mode === 'embeddingProvider') {
      // Tiny list (typically 2-4 entries), no caching infrastructure needed.
      // Unconfigured providers are shown honestly (isConfigured: false), never hidden.
      return this.embeddingProviders.map((provider) => ({
        id: provider.id,
        label: provider.label,
        detail: `${provider.dimensions}d${provider.configured ? '' : ' · unconfigured'}`,
        isConfigured: provider.configured,
      }));
    }
    if (this.mode === 'choice') {
      return this.getChoices().map((choice) => ({ id: choice.id, label: choice.label, detail: choice.detail }));
    }
    // effort mode
    if (this.presentation.effortStyle === 'descriptions')
      return this.effortLevels.map((level) => ({
        id: level,
        label: level,
        detail: this.effortDetails.get(level) ?? (Object.hasOwn(EFFORT_DESCRIPTIONS, level) ? EFFORT_DESCRIPTIONS[level as keyof typeof EFFORT_DESCRIPTIONS] : '') ?? '',
      }));
    return buildEffortItems(this.effortLevels, this.effortPresentation?.choices);
  }

  /** Get count of selectable (non-header) items in current mode. */
  getItemCount(): number {
    if (this.mode === 'model') return this.getFilteredModels().length;
    if (this.mode === 'provider') return this.getFilteredProviders().length;
    if (this.mode === 'embeddingProvider') return this.embeddingProviders.length;
    if (this.mode === 'choice') return this.getChoices().length;
    return this.effortLevels.length;
  }

  /**
   * Move selection up (stops at 0, no wrap to avoid going off-screen).
   * Updates scrollOffset to keep selection visible.
   */
  moveUp(maxVisible = 20): void {
    const count = this.getItemCount();
    if (count === 0) return;
    if (this.selectedIndex > 0) {
      this.selectedIndex--;
      this._scrollToSelection(maxVisible);
    }
    // At index 0, stop. Do NOT wrap to count-1 (that puts selection off-screen).
  }

  /**
   * Move selection down (wraps to 0 at bottom).
   * Updates scrollOffset to keep selection visible.
   */
  moveDown(maxVisible = 20): void {
    const count = this.getItemCount();
    if (count === 0) return;
    this.selectedIndex = this.selectedIndex < count - 1 ? this.selectedIndex + 1 : 0;
    this._scrollToSelection(maxVisible);
  }

  /** Get the currently highlighted model, or null if not in model mode / empty. */
  getSelected(): ModelDefinition | null {
    if (this.mode !== 'model') return null;
    const filtered = this.getFilteredModels();
    if (filtered.length === 0) return null;
    return filtered[this.selectedIndex] ?? null;
  }

  // ── Private helpers ─────────────────────────────────────────────────────────────────────

  private _clampSelection(): void {
    const count = this.getItemCount();
    if (count === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
    } else if (this.selectedIndex >= count) {
      this.selectedIndex = count - 1;
    }
    // Clamp scrollOffset too
    const maxOffset = Math.max(0, count - 1);
    if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;
  }

  /**
   * Adjust scrollOffset so selectedIndex is within the visible window [scrollOffset, scrollOffset + maxVisible).
   * Called after every navigation action.
   */
  _scrollToSelection(maxVisible: number): void {
    if (this.selectedIndex < this.scrollOffset) {
      // Selection moved above viewport, scroll up
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + maxVisible) {
      // Selection moved below viewport, scroll down
      this.scrollOffset = this.selectedIndex - maxVisible + 1;
    }
  }

  getSyntheticModelInfo(modelId: string): ReturnType<ProviderRegistry['getSyntheticModelInfoFromCatalog']> {
    return this.providerRegistry.getSyntheticModelInfoFromCatalog(modelId);
  }

  /**
   * Returns the ordered backend ladder for a synthetic model.
   * Each entry describes a real provider/model that the synthetic model routes to.
   * Returns null when the model ID is not found in the synthetic catalog.
   */
  getSyntheticChain(modelId: string): Array<{ position: number; provider: string; model: string; registryKey: string }> | null {
    const canonical = this.providerRegistry.getSyntheticCanonicalModels?.() ?? [];
    const entry = canonical.find((m) => m.id === modelId);
    if (!entry) return null;
    return entry.backends.map((b, idx) => ({
      position: idx,
      provider: b.providerName,
      model: b.modelId,
      registryKey: b.registryKey ?? `${b.providerName}:${b.modelId}`,
    }));
  }

  getBenchmarkEntry(model: ModelDefinition) {
    return this.benchmarkStore.getBenchmarks(model.id) ?? this.benchmarkStore.getBenchmarks(model.displayName);
  }

  clearFilteredCaches(): void {
    this.filteredModelsCache = null;
    this.filteredProvidersCache = null;
    this.modelItemsCache = null;
    this.providerItemsCache = null;
  }

  private clearCaches(): void {
    this.clearFilteredCaches();
  }
}
