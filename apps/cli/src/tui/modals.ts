/**
 * Thin facade re-exporting all TUI workspace modals from cohesive submodules.
 */

export {
  type SurfaceModalBuildOptions,
  computeModalBodyHeight,
  measureSurfaceModalScroll,
  buildSurfaceModalLayer,
  NARROW_MODAL_BREAKPOINT,
} from './modals/layout.ts';

export {
  type ChangesViewScope,
  type ChangedFileEntry,
  buildSteerMessageFromReviewComments,
  canStopCommit,
  commitViewOf,
  isUnstaging,
  measureChangesDiffMaxScroll,
  buildChangesModal,
  filterBookmarks,
  buildBookmarksModal,
} from './modals/changes-diff.ts';

export {
  type ContextMessageSummary,
  contextInspectorHeaderLines,
  computeContextInspectorMaxScrollBack,
  measureContextInspectorScroll,
  buildContextInspectorModal,
  type CompactionHistoryEntry,
  buildCompactionModal,
  measureShortcutsModalScroll,
  buildShortcutsHelpModal,
  type FillableTemplate,
  type ResourceInspectorItem,
  filterInspectorItems,
  buildResourceInspectorModal,
  maxOpenItemScroll,
} from './modals/inspectors.ts';

export {
  type ModelGroupBy,
  type ModelCategoryFilter,
  type ModelCatalogSyntheticMeta,
  type ModelCatalogEntry,
  type ModelWorkspaceProviderSummary,
  type ModelWorkspaceFlatEntry,
  type GroupedModelSection,
  getBareModelName,
  buildModelWorkspaceProviderSummaries,
  resolveModelWorkspaceView,
  groupModelCatalog,
  buildModelWorkspaceModal,
} from './modals/model-workspace.ts';

export {
  type McpWorkspaceServerEntry,
  filterMcpServers,
  mcpProjectText,
  buildMcpWorkspaceModal,
  type ProviderFilterTab,
  type SubscriptionAuthKind,
  type ProviderModalEntry,
  type ProviderOAuthModalState,
  type ProgramSignInView,
  fieldToFill,
  filterProviderModalEntries,
  newConnectionEntry,
  buildProvidersModal,
  buildProgramServerModal,
  type DriverModalEntry,
  driverSetupKeys,
  keepsConversations,
  buildDriversModal,
  type PermissionsTab,
  type PermissionRuleEntry,
  type NeverRunEntry,
  type ExposureEntry,
  buildPermissionsModal,
} from './modals/providers-drivers.ts';

export {
  buildCommandPaletteModal,
  type SessionModalEntry,
  filterSessionModalEntries,
  buildSessionPickerModal,
  type ModuleModalEntry,
  filterModuleModalEntries,
  buildModulesModal,
} from './modals/session-modules.ts';

export {
  type PluginModalEntry,
  type PluginBundleSummaryEntry,
  type PluginManagerListItem,
  type PluginConfirmAction,
  filterPluginManagerItems,
  buildPluginsManagerModal,
  type PluginPanelModalEntry,
  type PanelInteractiveTarget,
  getPanelKey,
  extractPanelInteractiveTargets,
  buildPanelsModal,
} from './modals/plugins-panels.ts';

export {
  ONBOARDING_TOPICS,
  type OnboardingTopic,
  type OnboardingFieldKind,
  type OnboardingField,
  buildOnboardingWizardModal,
  SETTINGS_TOPICS,
  type SettingsTopic,
  type SettingsEntryKind,
  type SettingsModalEntry,
  type SettingsLiveContext,
  filterSettingsEntries,
  isSettingsSidebarVisible,
  buildSettingsModal,
  buildAutonomyModal,
  buildThemePickerModal,
} from './modals/settings.ts';

export {
  HOST_ROUTE_TIERS,
  type HostField,
  type HostModalEntry,
  type HostFormModalState,
  filterHostModalEntries,
  buildHostsModal,
} from './modals/hosts.ts';
