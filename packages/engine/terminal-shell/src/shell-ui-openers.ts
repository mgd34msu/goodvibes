import { isSecretConfigKey, type ConfigManager, type SubscriptionManager } from '@goodvibes/engine/platform/platform/config';
import type { McpRegistry } from '@goodvibes/engine/platform/platform/mcp';
import type { ProviderRegistry } from '@goodvibes/engine/platform/platform/providers';
import type { ServiceInspectionQuery } from '@goodvibes/engine/platform/platform/runtime/ui';
import { runDaemonCapability, type CommandActionContext, type DaemonCapabilityBinding } from './command-actions/index.js';
import { openCommandPaletteOn, type PaletteShortcut } from './command-palette.js';
import { runPickedCommand } from './command-registry.js';
import type { OpenSelection } from './selection-modal.js';
import type { SettingsScreenProgram } from './settings-screen/screen.js';
import { routeSettingWrites } from './settings-writes.js';
import type { SurfaceModalHost } from './surface-modal-host.js';

interface CommonModal {
  open(): unknown;
}
interface CommonUiInput<Context> {
  openSelection: OpenSelection;
  readonly contextInspectorModal: CommonModal;
  readonly bookmarkModal: CommonModal;
  readonly sessionPickerModal: CommonModal;
  indicatorFocused: boolean;
  openMcpWorkspace(context: Context): unknown;
}

/** Wire shared modal transitions; product-only openers and authority remain in product composition. */
export function createCommonShellUiOpeners<Context>(options: {
  readonly input: CommonUiInput<Context>;
  readonly commandContext: Context;
  readonly render: () => void;
}) {
  const { input, render, commandContext } = options;
  const open = (modal: CommonModal) => {
    modal.open();
    render();
  };
  return {
    openSelection: ((title, items, opts, callback) => input.openSelection(title, items, opts, callback)) as OpenSelection,
    openContextInspector: () => open(input.contextInspectorModal),
    openBookmarkModal: () => open(input.bookmarkModal),
    openSessionPicker: () => open(input.sessionPickerModal),
    openMcpWorkspace: () => {
      input.openMcpWorkspace(commandContext);
      render();
    },
    focusPrompt: () => {
      input.indicatorFocused = false;
      render();
    },
  };
}

/** Flatten a product's shortcut groups plus the `keybindings.json` edit hint into command-palette rows. */
export function buildPaletteShortcuts<KM extends { getConfigPath(): string }>(
  keybindingsManager: KM | undefined,
  getShortcutGroups: (manager: KM) => readonly { readonly items: readonly (readonly [string, string])[] }[],
): readonly PaletteShortcut[] {
  if (!keybindingsManager) return [];
  return [
    ...getShortcutGroups(keybindingsManager).flatMap((group) => group.items.map(([key, description]) => ({ key, description }))),
    {
      key: 'keybindings.json',
      description: 'Change any key in its file',
      detail: `Edit ${keybindingsManager.getConfigPath()}: { "action": { "key": "x", "ctrl": true } }.`,
    },
  ];
}

/**
 * Shared command-palette opener used by both `goodvibes` (TUI) and
 * `goodvibes-agent` (Agent): opens on the modal stack, tracks palette usage
 * beside history when history saving is enabled, runs picked commands through
 * `runPickedCommand`, and fills `/<name> ` into the composer when requested.
 */
export function createCommandPaletteOpener(options: {
  readonly input: {
    prompt: string;
    cursorPos: number;
    commandMode: boolean;
    readonly surfaceModals: SurfaceModalHost;
    readonly commandRegistry?: { getVisible(): Parameters<typeof openCommandPaletteOn>[0]['commands'] extends () => infer R ? R : never } | null | undefined;
    readonly autocomplete?: { reset(): void } | null | undefined;
  };
  readonly commandContext: {
    executeCommand?: Parameters<typeof runPickedCommand>[0] | undefined;
    print(message: string): unknown;
    focusPrompt?: (() => void) | undefined;
    readonly workspace?: {
      readonly shellPaths?: { resolveUserPath(root: string, file: string): string } | undefined;
    } | undefined;
  };
  readonly configManager: Pick<ConfigManager, 'get'>;
  readonly surfaceRoot: string;
  readonly categories: () => ReadonlyMap<string, string>;
  readonly shortcuts: () => readonly PaletteShortcut[];
  readonly extraKeywords?: ReadonlyMap<string, readonly string[]> | undefined;
  readonly describe?: ((id: string) => string | undefined) | undefined;
  readonly render: () => void;
}): () => void {
  const { input, commandContext, configManager, surfaceRoot, categories, shortcuts, extraKeywords, describe, render } = options;
  return () => {
    openCommandPaletteOn({
      modals: input.surfaceModals,
      commands: () => input.commandRegistry?.getVisible(),
      categories,
      ...(extraKeywords ? { extraKeywords } : {}),
      shortcuts,
      ...(describe ? { describe } : {}),
      usageFile:
        configManager.get('behavior.saveHistory') === false
          ? undefined
          : commandContext.workspace?.shellPaths?.resolveUserPath(surfaceRoot, 'palette-usage.json'),
      run: (name, args) => runPickedCommand(commandContext.executeCommand, name, [...args], (message) => commandContext.print(message)),
      fill: (name) => {
        input.prompt = `/${name} `;
        input.cursorPos = input.prompt.length;
        input.commandMode = true;
        input.autocomplete?.reset();
        commandContext.focusPrompt?.();
      },
      render,
    });
  };
}

/**
 * Wire `routeSettingWrites` through `settings.set` and construct the shared
 * {@link SettingsScreenProgram} descriptor for TUI or Agent.
 */
export function createWiredSettingsScreenProgram<Ctx extends CommandActionContext = CommandActionContext>(options: {
  readonly program: 'tui' | 'agent';
  readonly configManager: SettingsScreenProgram['configManager'];
  readonly featureFlags: SettingsScreenProgram['featureFlags'];
  readonly mcpRegistry: Pick<McpRegistry, 'listServerSecurity'>;
  readonly subscriptionManager: SubscriptionManager;
  readonly serviceRegistry: Pick<ServiceInspectionQuery, 'getAll'>;
  readonly providerRegistry: Pick<ProviderRegistry, 'getSelectableModels' | 'has'>;
  readonly capabilityBinding: DaemonCapabilityBinding<Ctx>;
  readonly pickers: SettingsScreenProgram['pickers'];
  readonly sessionMode?: SettingsScreenProgram['sessionMode'] | undefined;
  readonly takeAppliedThemeMessage: (key: string) => string | undefined;
  readonly onAfterNonThemeChange: (change: {
    readonly key: string;
    readonly previousValue: unknown;
    readonly value: unknown;
  }) => { readonly message?: string | undefined } | void;
}): SettingsScreenProgram {
  routeSettingWrites(async (ctx, key, value) => {
    await runDaemonCapability(
      'settings.set',
      { key, value: isSecretConfigKey(key) ? String(value ?? '') : JSON.stringify(value ?? '') },
      ctx as Ctx,
      options.capabilityBinding,
    );
  });

  return {
    program: options.program,
    configManager: options.configManager,
    featureFlags: options.featureFlags,
    mcpRegistry: options.mcpRegistry,
    subscriptions: { manager: options.subscriptionManager, services: options.serviceRegistry },
    models: () =>
      options.providerRegistry
        .getSelectableModels()
        .filter((model) => options.providerRegistry.has(model.provider))
        .map((model) => ({ id: model.id, provider: model.provider, displayName: model.displayName })),
    pickers: options.pickers,
    ...(options.sessionMode ? { sessionMode: options.sessionMode } : {}),
    afterChange: (change) => {
      const themeMessage = options.takeAppliedThemeMessage(String(change.key));
      if (themeMessage !== undefined) return { message: themeMessage };
      return options.onAfterNonThemeChange(change);
    },
  };
}
