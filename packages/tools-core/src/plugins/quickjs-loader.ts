import { AsyncLocalStorage } from 'node:async_hooks';
import { firstChars, type RiskClass } from '@goodvibes/contracts';
import { isLongNumber } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, isCloudMetadataHost } from '@goodvibes/sandbox';
import type { QuickJSHandle } from 'quickjs-emscripten-core';
import type { JsonSchemaObject } from '../json-schema.ts';
import { createIsolatedQuickJsModule } from '../quickjs-module.ts';
import { NotPassedOnError } from '../quickjs-values.ts';
import { textOfValue } from '../script-texts.ts';
import { bundleLimitedPluginSource } from './bundler.ts';
import { createQuickJsVmSession } from './quickjs-bridge.ts';
import { attachPluginHostApis } from './quickjs-host-api.ts';
import {
  PluginTierRefusalError,
  resolveCapabilityManifest,
  type PluginCapability,
  type PluginTrustTier,
} from './trust.ts';
import {
  LIMITED_PLUGIN_MEMORY_BYTES,
  LIMITED_PLUGIN_STACK_BYTES,
  MAX_CHANNEL_WEBHOOK_BODY_BYTES,
  MAX_PANEL_DESCRIPTION_CHARS,
  MAX_SANDBOX_DESCRIPTION_CHARS,
  MAX_SANDBOX_EVENT_DEPTH,
  MAX_SANDBOX_EVENT_NAME_CHARS,
  MAX_SANDBOX_EVENT_SUBSCRIPTIONS,
  MAX_SANDBOX_PANEL_ID_CHARS,
  MAX_SANDBOX_PANEL_TITLE_CHARS,
  MAX_SANDBOX_REGISTRATIONS_PER_SURFACE,
  MAX_SANDBOX_SELECTOR_ID_CHARS,
  PLUGIN_COMMAND_NAME_RE,
  PLUGIN_PANEL_SLOTS,
  PLUGIN_TOOL_NAME_RE,
  VALID_GATEWAY_ACCESS,
  VALID_GATEWAY_TRANSPORTS,
  VALID_HOOK_ACTIONS,
  bytesOfText,
  extractPluginToolMetadata,
  isInvalidPluginSelectorIdentifier,
  isPluginEventSubscriptionAllowed,
  normalizePanelRenderOutput,
  normalizePanelSlot,
  normalizePluginCommandName,
  pluginIsEnding,
  timeLimit,
  tooLargeForPlugin,
  validatePluginChannelWebhookPath,
  validatePluginProviderRegistration,
  validatePluginVirtualModelRegistration,
  type BridgedPluginChannel,
  type BridgedPluginCommand,
  type BridgedPluginGatewayMethod,
  type BridgedPluginHook,
  type BridgedPluginHookAction,
  type BridgedPluginHookType,
  type BridgedPluginPanel,
  type BridgedPluginProvider,
  type BridgedPluginTool,
  type BridgedPluginVirtualModel,
  type LoadLimitedPluginOptions,
  type PluginBundle,
  type PluginPanelRenderedOutput,
  type PluginPanelSlot,
  type SandboxedPluginInstance,
} from './validators.ts';

/**
 * The plugin's bundled script as a function that gives its exports, without any globals of the host. Libraries that look for a
 * module by a name they put together ask `require` for it: they are told that it is missing, as Node would.
 */
function wrapPluginScript(code: string): string {
  return `(function() {
    var module = { exports: {} };
    var exports = module.exports;
    var require = function(name) { throw new Error('Cannot find module "' + name + '": a plugin has only what was built into it.'); };
    ${code}
    return module.exports;
  })`;
}

/** The plugin's `console` writes to its log. */
const CONSOLE_LEVELS = [['debug', 'debug'], ['log', 'info'], ['info', 'info'], ['trace', 'info'], ['warn', 'warn'], ['error', 'error']] as const;

/** Refuses a bundled script that its sandbox can't read or has no room for. None of it is run. */
export async function assertPluginSandboxTakes(code: string): Promise<void> {
  const quickjs = await createIsolatedQuickJsModule();
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(LIMITED_PLUGIN_MEMORY_BYTES);
  runtime.setMaxStackSize(LIMITED_PLUGIN_STACK_BYTES);
  const ctx = runtime.newContext();
  const { error } = ctx.evalCode(wrapPluginScript(code), 'plugin.cjs', { compileOnly: true });
  if (!error) return;
  const refused: unknown = ctx.dump(error);
  const reason = String((refused as { readonly message?: unknown } | null)?.message ?? refused);
  const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;
  throw new Error(reason === 'out of memory'
    ? `The plugin's script comes to ${mb(Buffer.byteLength(code))}. That is too much for its sandbox, which has ${mb(LIMITED_PLUGIN_MEMORY_BYTES)} of memory for the script and all it works with.`
    : `The plugin's sandbox can't read the script: ${reason}`);
}

/**
 * Load and execute a `untrusted` or `limited` plugin inside an isolated QuickJS-WASM VM.
 */
export async function loadLimitedPluginInSandbox(
  options: LoadLimitedPluginOptions,
): Promise<SandboxedPluginInstance> {
  const capRes = resolveCapabilityManifest(options.declaredCapabilities, options.trustTier);
  if (!capRes.allowedToStart) {
    throw new PluginTierRefusalError(
      `Plugin "${options.pluginId}" declares high-risk capabilities (${capRes.highRiskWithheld.join(', ')}) unavailable at tier "${options.trustTier}".`,
      capRes.highRiskWithheld[0]!,
      'trusted',
    );
  }
  const grantedSet = new Set<PluginCapability>(capRes.granted);
  const readFiles = async (): Promise<PluginBundle> => {
    const { code, ...sheets } = await bundleLimitedPluginSource(
      options.pluginDir,
      options.entry ?? 'index.js',
      options.snapshot ? { snapshot: options.snapshot } : undefined,
    );
    return { script: bytesOfText(code), ...sheets };
  };
  const { script, css, leftOut } = options.bundle ?? await readFiles();

  const eventListeners = new Map<string, Set<QuickJSHandle>>();
  let apiObj: QuickJSHandle | undefined;

  const vm = await createQuickJsVmSession(options, (wasmFault) => {
    eventListeners.clear();
    if (!wasmFault && apiObj) {
      try { apiObj.dispose(); } catch { /* ignore */ }
    }
  });
  const { ctx } = vm;

  const commands: BridgedPluginCommand[] = [];
  const tools: BridgedPluginTool[] = [];
  const providers: BridgedPluginProvider[] = [];
  const virtualModels: BridgedPluginVirtualModel[] = [];
  const gatewayMethods: BridgedPluginGatewayMethod[] = [];
  const channels: BridgedPluginChannel[] = [];
  const hooks: BridgedPluginHook[] = [];
  const panels: BridgedPluginPanel[] = [];
  const localEventDepthStore = new AsyncLocalStorage<number>();

  const dispatchLocalEvent = async (eventName: string, payload: unknown, inheritedDepth?: number): Promise<void> => {
    if (vm.isDisposed()) return;
    const exact = eventListeners.get(eventName);
    const wildcard = eventName !== '*' ? eventListeners.get('*') : undefined;
    const listeners: QuickJSHandle[] = [];
    if (exact) listeners.push(...exact);
    if (wildcard) listeners.push(...wildcard);
    if (listeners.length === 0) return;
    const currentDepth = localEventDepthStore.getStore() ?? 0;
    const nextDepth = inheritedDepth !== undefined
      ? Math.max(currentDepth + 1, inheritedDepth)
      : currentDepth + 1;
    if (nextDepth > MAX_SANDBOX_EVENT_DEPTH) {
      throw new Error(`Plugin "${options.pluginId}" event dispatch depth limit (${MAX_SANDBOX_EVENT_DEPTH}) exceeded`);
    }
    // None waits until another is done with it: that can take as long as a program or a request does
    const heard = await localEventDepthStore.run(nextDepth, () => Promise.allSettled(listeners.map(async (listener) => {
      if (vm.isDisposed() || !listener.alive) return;
      const stillSubscribed =
        eventListeners.get(eventName)?.has(listener) === true
        || (eventName !== '*' && eventListeners.get('*')?.has(listener) === true);
      if (stillSubscribed) await vm.callVmFunction(listener, [payload]);
    })));
    for (const one of heard) if (one.status === 'rejected') throw one.reason;
  };

  const requireCap = (
    cap: PluginCapability,
    requiredTier: PluginTrustTier = 'limited',
  ): QuickJSHandle | { error: QuickJSHandle } | undefined => {
    if (!grantedSet.has(cap)) {
      return vm.returnStampedRefusal(
        new PluginTierRefusalError(
          `Plugin "${options.pluginId}" lacks capability "${cap}" (tier: ${options.trustTier}).`,
          cap,
          requiredTier,
        ),
      );
    }
    return undefined;
  };

  const giveLogLine = (level: string, parts: readonly QuickJSHandle[]): void => {
    let leftOut = 0;
    const texts = parts.map((part) => textOfValue(vm.dumpForLog(part, (chars) => { leftOut += chars; })));
    options.host?.log?.(level, texts.join(' '), leftOut);
  };

  // What ordinary libraries expect to find besides the language itself
  const consoleObj = ctx.newObject();
  for (const [name, level] of CONSOLE_LEVELS) vm.attachFn(consoleObj, name, (...args) => giveLogLine(level, args));
  ctx.setProp(ctx.global, 'console', consoleObj);
  consoleObj.dispose();
  for (const [name, recode] of [['atob', atob], ['btoa', btoa]] as const) {
    vm.attachFn(ctx.global, name, (valueH) => {
      const value = !valueH ? '' : ctx.typeof(valueH) === 'string' ? vm.takeText(valueH, `The text for ${name}`) : vm.takeVm(valueH);
      try {
        return vm.toQuickJsValue(recode(String(isLongNumber(value) ? value.rawJSON : value)));
      } catch (err) {
        throw err instanceof NotPassedOnError ? tooLargeForPlugin(`What ${name} makes of the text`) : err;
      }
    });
  }

  // Build bridged PluginAPI object inside the VM
  apiObj = ctx.newObject();

  vm.attachFn(apiObj, 'log', (levelH, msgH) => {
    giveLogLine(levelH ? String(vm.dumpVm(levelH)) : 'info', msgH ? [msgH] : []);
  });

  vm.attachFn(apiObj, 'getConfig', (keyH) => {
    const key = keyH ? String(vm.dumpVm(keyH)) : '';
    const val = options.host?.getConfig?.(key);
    return vm.toQuickJsValueNoThrow(val);
  });

  vm.attachFn(apiObj, 'registerCommand', (nameH, descH, handlerH) => {
    const refused = requireCap('register.command', 'limited');
    if (refused) return refused;
    if (commands.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum command registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const rawName = nameH ? vm.dumpVm(nameH) : undefined;
    const name = typeof rawName === 'string' ? normalizePluginCommandName(rawName) : null;
    const rawDesc = descH ? vm.dumpVm(descH) : '';
    const description = typeof rawDesc === 'string' ? firstChars(rawDesc, MAX_SANDBOX_DESCRIPTION_CHARS) : '';
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return vm.returnSafeError(
        !handlerH || ctx.typeof(handlerH) !== 'function'
          ? 'registerCommand requires (name, description, handler)'
          : `registerCommand name "${String(rawName ?? '').slice(0, 64)}" is invalid: must match optional "/" followed by ${PLUGIN_COMMAND_NAME_RE.source}`,
      );
    }
    const retained = vm.retain(handlerH);
    let unregistered = false;
    let registeredOnHost = false;
    const cmd: BridgedPluginCommand = {
      name,
      description,
      execute: async (args, print, cmdCtx) => {
        if (vm.isDisposed() || vm.isCpuQuarantined() || vm.isHostOom()) {
          throw new Error(
            vm.getCpuQuarantineReason()
              ?? (vm.isHostOom() ? `Plugin "${options.pluginId}" exceeded memory limit` : `Plugin "${options.pluginId}" is disposed`),
          );
        }
        if (unregistered) throw new Error(`Command "${name}" has been unregistered`);
        return vm.callVmCommand(retained, args, print, cmdCtx);
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        vm.release(retained);
        const idx = commands.indexOf(cmd);
        if (idx >= 0) commands.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onCommandUnregistered?.(cmd);
        }
      },
    };
    commands.push(cmd);
    try {
      options.host?.onCommandRegistered?.(cmd);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        cmd.unregister();
      });
    } catch (err) {
      cmd.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerTool', (nameH, schemaH, handlerH, optsH) => {
    const refused = requireCap('register.tool', 'limited');
    if (refused) return refused;
    if (tools.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum tool registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const name = vm.readTrimmedString(nameH);
    const rawSchema = vm.isNonNullObject(schemaH) ? vm.dumpVm(schemaH) : undefined;
    const schema = rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
      ? (rawSchema as Record<string, unknown>)
      : {};
    const rawOpts = vm.isNonNullObject(optsH) ? vm.dumpVm(optsH) : undefined;
    const toolOpts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts)
      ? (rawOpts as Record<string, unknown>)
      : undefined;
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return vm.returnSafeError('registerTool requires (name, schema, handler)');
    }
    if (!PLUGIN_TOOL_NAME_RE.test(name)) {
      return vm.returnSafeError(`registerTool name "${name.slice(0, 64)}" must match ${PLUGIN_TOOL_NAME_RE.source}`);
    }
    let meta: { readonly riskClass: RiskClass; readonly description: string; readonly inputSchema: JsonSchemaObject };
    try {
      meta = extractPluginToolMetadata(schema, toolOpts, grantedSet);
    } catch (err) {
      return vm.returnSafeError(err instanceof Error ? err.message : String(err));
    }
    const retained = vm.retain(handlerH);
    let unregistered = false;
    let registeredOnHost = false;
    const tool: BridgedPluginTool = {
      name,
      description: firstChars(meta.description, MAX_SANDBOX_DESCRIPTION_CHARS),
      riskClass: meta.riskClass,
      schema,
      inputSchema: meta.inputSchema,
      execute: (args) => {
        if (unregistered) {
          return Promise.reject(new Error(`Tool "${name}" has been unregistered`));
        }
        return vm.callVmFunction(retained, [args]);
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        vm.release(retained);
        const idx = tools.indexOf(tool);
        if (idx >= 0) tools.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onToolUnregistered?.(tool);
        }
      },
    };
    tools.push(tool);
    try {
      options.host?.onToolRegistered?.(tool);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        tool.unregister();
      });
    } catch (err) {
      tool.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerProvider', (nameH, cfgH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return refused;
    if (providers.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum provider registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const name = vm.readTrimmedString(nameH);
    if (!name || !vm.isNonNullObject(cfgH)) {
      return vm.returnSafeError('registerProvider requires a name and configuration object');
    }
    const rawCfg = vm.dumpVm(cfgH);
    const cfg = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg)
      ? (rawCfg as Record<string, unknown>)
      : undefined;
    const baseURL = typeof cfg?.['baseURL'] === 'string' ? cfg['baseURL'] : '';
    const models = cfg?.['models'];
    let validUrl = false;
    try {
      const safe = assertSafeServiceBaseUrl(baseURL, `plugin "${options.pluginId}" provider baseURL`);
      const u = new URL(safe);
      validUrl = (u.protocol === 'http:' || u.protocol === 'https:') && !isCloudMetadataHost(u.hostname);
    } catch {
      validUrl = false;
    }
    if (!cfg || !validUrl || !Array.isArray(models) || models.length === 0) {
      return vm.returnSafeError('registerProvider requires a safe http/https baseURL and non-empty models array');
    }
    const providerValidationErr = validatePluginProviderRegistration(options.pluginId, options.trustTier, name, cfg);
    if (providerValidationErr) {
      return vm.returnSafeError(providerValidationErr);
    }
    let unregistered = false;
    let registeredOnHost = false;
    const provider: BridgedPluginProvider = {
      name,
      baseURL,
      models,
      config: cfg,
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        const idx = providers.indexOf(provider);
        if (idx >= 0) providers.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onProviderUnregistered?.(provider);
        }
      },
    };
    providers.push(provider);
    try {
      options.host?.onProviderRegistered?.(name, cfg, provider);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        provider.unregister();
      });
    } catch (err) {
      provider.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerVirtualModel', (specH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return refused;
    if (virtualModels.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum virtual model registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!vm.isNonNullObject(specH)) {
      return vm.returnSafeError('registerVirtualModel requires an options object');
    }
    let id: string;
    const idH = ctx.getProp(specH, 'id');
    try {
      id = vm.readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let meta: Record<string, unknown>;
    let providerName: string | undefined;
    let retainedRoute: QuickJSHandle;
    const routeH = ctx.getProp(specH, 'route');
    try {
      if (!id || ctx.typeof(routeH) !== 'function') {
        return vm.returnSafeError('registerVirtualModel requires id and route(ctx) function');
      }
      const rawMeta = vm.dumpVm(specH);
      meta = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : {};
      if (meta['providerName'] !== undefined) {
        if (typeof meta['providerName'] !== 'string') {
          return vm.returnSafeError('registerVirtualModel providerName must be a string when provided');
        }
        providerName = meta['providerName'];
      }
      const vmValidationErr = validatePluginVirtualModelRegistration(id, providerName, options.trustTier);
      if (vmValidationErr) {
        return vm.returnSafeError(vmValidationErr);
      }
      retainedRoute = vm.retain(routeH);
    } finally {
      routeH.dispose();
    }
    let unregistered = false;
    let registeredOnHost = false;
    const virtualModel: BridgedPluginVirtualModel = {
      id,
      ...(typeof meta['displayName'] === 'string' ? { displayName: meta['displayName'] } : {}),
      ...(typeof meta['description'] === 'string' ? { description: meta['description'] } : {}),
      ...(providerName !== undefined ? { providerName } : {}),
      route: (routeCtx) => {
        if (unregistered) {
          return Promise.reject(new Error(`Virtual model "${id}" has been unregistered`));
        }
        return vm.callVmFunction(retainedRoute, [routeCtx]);
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        vm.release(retainedRoute);
        const idx = virtualModels.indexOf(virtualModel);
        if (idx >= 0) virtualModels.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onVirtualModelUnregistered?.(virtualModel);
        }
      },
    };
    virtualModels.push(virtualModel);
    try {
      options.host?.onVirtualModelRegistered?.(virtualModel);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        virtualModel.unregister();
      });
    } catch (err) {
      virtualModel.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerGatewayMethod', (descH, handlerH) => {
    const refused = requireCap('register.gateway', 'limited');
    if (refused) return refused;
    if (gatewayMethods.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum gateway method registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!vm.isNonNullObject(descH) || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return vm.returnSafeError('registerGatewayMethod requires (descriptor, handler)');
    }
    const raw = vm.dumpVm(descH);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return vm.returnSafeError('registerGatewayMethod requires a descriptor object');
    }
    const desc = raw as Record<string, unknown>;
    const rawId = typeof desc['id'] === 'string'
      ? desc['id'].trim()
      : typeof desc['method'] === 'string'
        ? desc['method'].trim()
        : '';
    if (isInvalidPluginSelectorIdentifier(rawId)) {
      return vm.returnSafeError(
        `registerGatewayMethod descriptor.id must be a non-empty identifier (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
      );
    }
    let access: 'public' | 'authenticated' | 'operator' | 'internal' = 'authenticated';
    if (desc['access'] !== undefined) {
      if (typeof desc['access'] !== 'string' || !VALID_GATEWAY_ACCESS.has(desc['access'])) {
        return vm.returnSafeError(`registerGatewayMethod descriptor.access "${String(desc['access']).slice(0, 64)}" is invalid`);
      }
      access = desc['access'] as 'public' | 'authenticated' | 'operator' | 'internal';
    }
    // Everybody that `access` lets in. Calls come in over HTTP or WebSocket.
    let transport: ('internal' | 'http' | 'ws' | 'ipc')[] = ['internal', 'http', 'ws'];
    if (desc['transport'] !== undefined) {
      if (!Array.isArray(desc['transport'])) {
        return vm.returnSafeError('registerGatewayMethod descriptor.transport must be an array');
      }
      const filtered: ('internal' | 'http' | 'ws' | 'ipc')[] = [];
      for (const item of desc['transport']) {
        if (typeof item !== 'string' || !VALID_GATEWAY_TRANSPORTS.has(item)) {
          return vm.returnSafeError(`registerGatewayMethod descriptor.transport entry "${String(item).slice(0, 64)}" is invalid`);
        }
        filtered.push(item as 'internal' | 'http' | 'ws' | 'ipc');
      }
      if (filtered.length > 0) transport = filtered;
    }
    if (desc['method'] !== undefined && typeof desc['method'] !== 'string') {
      return vm.returnSafeError('registerGatewayMethod descriptor.method must be a string when provided');
    }
    const methodName = typeof desc['method'] === 'string' && desc['method'].trim() ? desc['method'].trim() : rawId;
    if (isInvalidPluginSelectorIdentifier(methodName)) {
      return vm.returnSafeError(
        `registerGatewayMethod descriptor.method must be a non-empty identifier (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
      );
    }
    const validatedDesc: Record<string, unknown> = {
      ...desc,
      id: rawId,
      method: methodName,
      access,
      transport,
    };
    const retained = vm.retain(handlerH);
    let unregistered = false;
    let registeredOnHost = false;
    const invoke = (args: unknown): Promise<unknown> => {
      if (unregistered) {
        return Promise.reject(new Error(`Gateway method "${rawId}" has been unregistered`));
      }
      return vm.callVmFunction(retained, [args]);
    };
    const gwMethod: BridgedPluginGatewayMethod = {
      id: rawId,
      method: methodName,
      access,
      transport,
      descriptor: validatedDesc,
      invoke,
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        vm.release(retained);
        const idx = gatewayMethods.indexOf(gwMethod);
        if (idx >= 0) gatewayMethods.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onGatewayMethodUnregistered?.(gwMethod);
        }
      },
    };
    gatewayMethods.push(gwMethod);
    try {
      options.host?.onGatewayMethodRegistered?.(validatedDesc, invoke, gwMethod);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        gwMethod.unregister();
      });
    } catch (err) {
      gwMethod.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerChannelPlugin', (pluginH) => {
    const refused = requireCap('register.channel', 'limited');
    if (refused) return refused;
    if (channels.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum channel registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!vm.isNonNullObject(pluginH)) {
      return vm.returnSafeError('registerChannelPlugin requires a channel plugin object');
    }
    let id: string;
    const idH = ctx.getProp(pluginH, 'id');
    try {
      id = vm.readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let surface: string;
    const surfaceH = ctx.getProp(pluginH, 'surface');
    try {
      surface = vm.readTrimmedString(surfaceH);
    } finally {
      surfaceH.dispose();
    }
    let webhookPath: string;
    const pathH = ctx.getProp(pluginH, 'webhookPath');
    try {
      webhookPath = vm.readTrimmedString(pathH);
    } finally {
      pathH.dispose();
    }
    let retained: QuickJSHandle;
    let retainedSend: QuickJSHandle | undefined;
    let handlerH: QuickJSHandle | undefined;
    let sendH: QuickJSHandle | undefined;
    try {
      handlerH = ctx.getProp(pluginH, 'handleWebhook');
      sendH = ctx.getProp(pluginH, 'send');
      if (isInvalidPluginSelectorIdentifier(id)) {
        return vm.returnSafeError(
          `registerChannelPlugin requires a non-empty id (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
        );
      }
      if (isInvalidPluginSelectorIdentifier(surface)) {
        return vm.returnSafeError(
          `registerChannelPlugin requires a non-empty surface (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
        );
      }
      const pathErr = validatePluginChannelWebhookPath(webhookPath);
      if (pathErr) {
        return vm.returnSafeError(pathErr);
      }
      if (ctx.typeof(handlerH) !== 'function') {
        return vm.returnSafeError('registerChannelPlugin requires a handleWebhook function');
      }
      retained = vm.retain(handlerH);
      if (ctx.typeof(sendH) === 'function') {
        retainedSend = vm.retain(sendH);
      }
    } finally {
      if (handlerH?.alive) handlerH.dispose();
      if (sendH?.alive) sendH.dispose();
    }
    let unregistered = false;
    let registeredOnHost = false;
    const channel: BridgedPluginChannel = {
      id,
      surface,
      webhookPath,
      handleWebhook: async (body, headers, query = {}) => {
        if (unregistered) {
          throw new Error(`Channel plugin "${id}" has been unregistered`);
        }
        if (Buffer.byteLength(body, 'utf8') > MAX_CHANNEL_WEBHOOK_BODY_BYTES) {
          throw new Error(`Channel webhook body exceeded ${MAX_CHANNEL_WEBHOOK_BODY_BYTES} byte limit`);
        }
        return vm.callVmFunction(retained, [body, headers, query]);
      },
      ...(retainedSend
        ? {
            send: async (message: unknown) => {
              if (unregistered) {
                throw new Error(`Channel plugin "${id}" has been unregistered`);
              }
              return vm.callVmFunction(retainedSend, [message]);
            },
          }
        : {}),
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        vm.release(retained);
        if (retainedSend) vm.release(retainedSend);
        const idx = channels.indexOf(channel);
        if (idx >= 0) channels.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onChannelPluginUnregistered?.(channel);
        }
      },
    };
    channels.push(channel);
    try {
      options.host?.onChannelPluginRegistered?.(channel);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        channel.unregister();
      });
    } catch (err) {
      channel.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerHook', (patternH, defH) => {
    const refused = requireCap('register.hook', 'limited');
    if (refused) return refused;
    if (hooks.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum hook registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const pattern = vm.readTrimmedString(patternH);
    if (!pattern || !vm.isNonNullObject(defH)) {
      return vm.returnSafeError('registerHook requires (pattern, definition)');
    }
    let hookType: string;
    const typeH = ctx.getProp(defH, 'type');
    try {
      hookType = vm.readTrimmedString(typeH);
    } finally {
      typeH.dispose();
    }
    if (hookType !== 'callback' && options.trustTier !== 'trusted') {
      const safeHookType = hookType.slice(0, 64);
      return vm.returnStampedRefusal(
        new PluginTierRefusalError(
          `Hook type "${safeHookType}" is refused in "${options.trustTier}" tier; only callback hooks are allowed.`,
          `register.hook:${safeHookType}`,
          'trusted',
        ),
      );
    }

    let matchPredicate: Readonly<Record<string, unknown>> | undefined;
    const matchH = ctx.getProp(defH, 'match');
    try {
      if (vm.isNonNullObject(matchH)) {
        const dumpedMatch = vm.dumpVm(matchH);
        if (dumpedMatch && typeof dumpedMatch === 'object' && !Array.isArray(dumpedMatch)) {
          matchPredicate = dumpedMatch as Record<string, unknown>;
        }
      }
    } finally {
      matchH.dispose();
    }

    let hookAction: BridgedPluginHookAction | undefined;
    const actionH = ctx.getProp(defH, 'action');
    try {
      const rawAction = vm.readTrimmedString(actionH);
      if (rawAction && VALID_HOOK_ACTIONS.has(rawAction)) {
        hookAction = rawAction as BridgedPluginHookAction;
      }
    } finally {
      actionH.dispose();
    }

    let hookMessage: string | undefined;
    const msgH = ctx.getProp(defH, 'message');
    try {
      const rawMsg = vm.readTrimmedString(msgH);
      if (rawMsg) hookMessage = rawMsg;
    } finally {
      msgH.dispose();
    }

    let retained: QuickJSHandle | undefined;
    let commandStr: string | undefined;
    let promptStr: string | undefined;
    let timeout: ReturnType<typeof timeLimit> = {};

    if (hookType === 'callback') {
      const cbH = ctx.getProp(defH, 'callback');
      try {
        if (ctx.typeof(cbH) !== 'function') {
          return vm.returnSafeError('Callback hook requires a callback function');
        }
        retained = vm.retain(cbH);
      } finally {
        cbH.dispose();
      }
    } else if (hookType === 'command') {
      const shellRefused = requireCap('shell.exec', 'trusted');
      if (shellRefused) return shellRefused;
      const cmdH = ctx.getProp(defH, 'command');
      try {
        commandStr = vm.readTrimmedString(cmdH);
      } finally {
        cmdH.dispose();
      }
      if (!commandStr) {
        return vm.returnSafeError('Command hook requires a non-empty command string');
      }
      const timeoutH = ctx.getProp(defH, 'timeoutMs');
      try {
        timeout = timeLimit(vm.dumpVm(timeoutH));
      } finally {
        timeoutH.dispose();
      }
    } else if (hookType === 'prompt') {
      const promptH = ctx.getProp(defH, 'prompt');
      try {
        promptStr = vm.readTrimmedString(promptH);
      } finally {
        promptH.dispose();
      }
      if (!promptStr) {
        return vm.returnSafeError('Prompt hook requires a non-empty prompt string');
      }
    } else {
      return vm.returnSafeError(`Unsupported hook type "${hookType.slice(0, 64)}"; expected "callback", "command", or "prompt".`);
    }

    const normalizedHookType = hookType as BridgedPluginHookType;
    let unregistered = false;
    let registeredOnHost = false;
    const hook: BridgedPluginHook = {
      pattern,
      type: normalizedHookType,
      ...(commandStr !== undefined ? { command: commandStr } : {}),
      ...(promptStr !== undefined ? { prompt: promptStr } : {}),
      ...(matchPredicate !== undefined ? { match: matchPredicate } : {}),
      ...timeout,
      ...(hookAction !== undefined ? { action: hookAction } : {}),
      ...(hookMessage !== undefined ? { message: hookMessage } : {}),
      invoke: (payload) => {
        if (unregistered) {
          return Promise.reject(new Error(`Hook "${pattern}" has been unregistered`));
        }
        if (retained) {
          return vm.callVmFunction(retained, [payload]);
        }
        if (normalizedHookType === 'prompt') {
          return Promise.resolve({
            type: 'prompt',
            prompt: promptStr,
            ...(promptStr !== undefined ? { additionalContext: promptStr } : {}),
            ...(hookAction !== undefined ? { action: hookAction } : {}),
          });
        }
        return Promise.resolve({
          type: 'command',
          command: commandStr,
        });
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        if (retained) vm.release(retained);
        const idx = hooks.indexOf(hook);
        if (idx >= 0) hooks.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onHookUnregistered?.(hook);
        }
      },
    };
    hooks.push(hook);
    try {
      options.host?.onHookRegistered?.(hook);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        hook.unregister();
      });
    } catch (err) {
      hook.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'registerPanel', (specH) => {
    const refused = requireCap('register.panel', 'untrusted');
    if (refused) return refused;
    if (panels.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum panel registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!vm.isNonNullObject(specH)) {
      return vm.returnSafeError('registerPanel requires { id, title, render }');
    }
    let id: string;
    const idH = ctx.getProp(specH, 'id');
    try {
      id = vm.readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let title: string;
    const titleH = ctx.getProp(specH, 'title');
    try {
      title = vm.readTrimmedString(titleH);
    } finally {
      titleH.dispose();
    }
    let panelSlot: PluginPanelSlot | undefined;
    const slotH = ctx.getProp(specH, 'slot');
    const pageSlotH = ctx.getProp(specH, 'pageSlot');
    try {
      const slotKind = ctx.typeof(slotH);
      const pageSlotKind = ctx.typeof(pageSlotH);
      const chosenH =
        slotKind !== 'undefined' && !ctx.sameValue(slotH, ctx.null)
          ? slotH
          : pageSlotKind !== 'undefined' && !ctx.sameValue(pageSlotH, ctx.null)
            ? pageSlotH
            : undefined;
      if (chosenH) {
        const rawSlot = vm.readTrimmedString(chosenH);
        const normalized = normalizePanelSlot(rawSlot);
        if (!normalized) {
          return vm.returnSafeError(
            `registerPanel slot "${rawSlot.slice(0, 64)}" is invalid: must be one of ${PLUGIN_PANEL_SLOTS.join(', ')}`,
          );
        }
        panelSlot = normalized;
      }
    } finally {
      slotH.dispose();
      pageSlotH.dispose();
    }
    let description: string | undefined;
    const descH = ctx.getProp(specH, 'description');
    try {
      const rawDesc = vm.readTrimmedString(descH);
      if (rawDesc) {
        description = firstChars(rawDesc, MAX_PANEL_DESCRIPTION_CHARS);
      }
    } finally {
      descH.dispose();
    }
    let retained: QuickJSHandle;
    let retainedOnAction: QuickJSHandle | undefined;
    let renderH: QuickJSHandle | undefined;
    let onActionH: QuickJSHandle | undefined;
    try {
      renderH = ctx.getProp(specH, 'render');
      onActionH = ctx.getProp(specH, 'onAction');
      if (!id || !title || ctx.typeof(renderH) !== 'function') {
        return vm.returnSafeError('registerPanel requires id, title, and render(w, h) function');
      }
      if (id.length > MAX_SANDBOX_PANEL_ID_CHARS) {
        return vm.returnSafeError(`registerPanel id exceeds maximum length (${MAX_SANDBOX_PANEL_ID_CHARS} chars)`);
      }
      if (isInvalidPluginSelectorIdentifier(id)) {
        return vm.returnSafeError('registerPanel id must not contain whitespace, ":", "/", or control characters');
      }
      title = firstChars(title, MAX_SANDBOX_PANEL_TITLE_CHARS);
      const onActionKind = ctx.typeof(onActionH);
      if (onActionKind !== 'undefined' && !ctx.sameValue(onActionH, ctx.null)) {
        if (onActionKind !== 'function') {
          return vm.returnSafeError('registerPanel onAction must be a function when provided');
        }
        retainedOnAction = vm.retain(onActionH);
      }
      retained = vm.retain(renderH);
    } finally {
      if (renderH?.alive) renderH.dispose();
      if (onActionH?.alive) onActionH.dispose();
    }
    let unregistered = false;
    let registeredOnHost = false;
    const renderStructured = async (w: number, h: number): Promise<PluginPanelRenderedOutput> => {
      if (unregistered) {
        throw new Error(`Panel "${id}" has been unregistered`);
      }
      const raw = await vm.callVmFunction(retained, [w, h], true);
      return normalizePanelRenderOutput(raw);
    };
    const panel: BridgedPluginPanel = {
      id,
      title,
      ...(panelSlot !== undefined ? { slot: panelSlot } : {}),
      ...(description !== undefined ? { description } : {}),
      hasActions: retainedOnAction !== undefined,
      render: async (w, h) => {
        const rendered = await renderStructured(w, h);
        return rendered.content;
      },
      renderStructured,
      ...(retainedOnAction
        ? {
            onAction: async (actionId: string, payload?: unknown) => {
              if (unregistered) {
                throw new Error(`Panel "${id}" has been unregistered`);
              }
              return vm.callVmFunction(
                retainedOnAction,
                payload === undefined ? [actionId] : [actionId, payload],
                true,
              );
            },
          }
        : {}),
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        vm.release(retained);
        if (retainedOnAction) vm.release(retainedOnAction);
        const idx = panels.indexOf(panel);
        if (idx >= 0) panels.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onPanelUnregistered?.(panel);
        }
      },
    };
    panels.push(panel);
    try {
      options.host?.onPanelRegistered?.(panel);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        panel.unregister();
      });
    } catch (err) {
      panel.unregister();
      throw err;
    }
  });

  vm.attachFn(apiObj, 'onEvent', (nameH, handlerH) => {
    const eventName = vm.readTrimmedString(nameH);
    if (!eventName || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return vm.returnSafeError('onEvent requires (eventName, handler)');
    }
    if (eventName.length > MAX_SANDBOX_EVENT_NAME_CHARS) {
      return vm.returnSafeError(`Event name exceeds maximum length (${MAX_SANDBOX_EVENT_NAME_CHARS} chars)`);
    }
    let totalEventListeners = 0;
    for (const listenerSet of eventListeners.values()) {
      totalEventListeners += listenerSet.size;
    }
    if (totalEventListeners >= MAX_SANDBOX_EVENT_SUBSCRIPTIONS) {
      return vm.returnSafeError(`Plugin "${options.pluginId}" exceeded maximum event subscriptions (${MAX_SANDBOX_EVENT_SUBSCRIPTIONS})`);
    }
    const subCheck = isPluginEventSubscriptionAllowed(eventName, options.trustTier, grantedSet);
    if (!subCheck.allowed) {
      return vm.returnStampedRefusal(
        new PluginTierRefusalError(
          subCheck.reason ?? `Plugin "${options.pluginId}" is not permitted to subscribe to event "${eventName.slice(0, 64)}".`,
          'events:read',
          'trusted',
        ),
      );
    }
    const retained = vm.retain(handlerH);
    let set = eventListeners.get(eventName);
    const isNewEvent = !set;
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(retained);
    if (isNewEvent) {
      try {
        options.host?.onEventSubscribed?.(eventName);
      } catch (err) {
        set.delete(retained);
        if (set.size === 0) eventListeners.delete(eventName);
        vm.release(retained);
        throw err;
      }
    }
    return ctx.newFunction('unsubscribe', () => {
      if (set?.delete(retained)) {
        vm.release(retained);
        if (set.size === 0) {
          eventListeners.delete(eventName);
          options.host?.onEventUnsubscribed?.(eventName);
        }
      }
    });
  });

  attachPluginHostApis(vm, apiObj, options, grantedSet, dispatchLocalEvent, localEventDepthStore);

  const deactivateHandle = await vm.runActivation(wrapPluginScript(new TextDecoder().decode(script)), `${options.pluginId}.cjs`, apiObj);

  return {
    pluginId: options.pluginId,
    trustTier: options.trustTier,
    grantedCapabilities: capRes.granted,
    commands,
    tools,
    providers,
    virtualModels,
    gatewayMethods,
    channels,
    hooks,
    panels,
    script,
    css,
    leftOut,
    get disposed(): boolean {
      return vm.isDisposed();
    },
    emitEvent: async (eventName, payload) => {
      await dispatchLocalEvent(eventName, payload);
    },
    hasDeactivate: deactivateHandle !== undefined,
    deactivate: async () => {
      if (vm.isDisposed()) return;
      vm.leaving.abort(pluginIsEnding(options.pluginId));
      try {
        if (deactivateHandle) await vm.callVmFunction(deactivateHandle, []);
      } finally {
        vm.dispose();
      }
    },
    dispose: vm.dispose,
  };
}
