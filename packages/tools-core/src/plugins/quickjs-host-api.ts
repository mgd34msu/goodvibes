import type { AsyncLocalStorage } from 'node:async_hooks';
import type { QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';
import { parseJsonExactly } from '@goodvibes/redaction';
import { assertSafePublicHttpUrl } from '@goodvibes/sandbox';
import { assertNoUnconsumedSecretRefs } from '../secret-ref-store.ts';
import {
  assertPluginAllowedDomain,
  assertPluginAllowedPath,
} from './path-domain-guard.ts';
import { getActivePluginWorkspaceRoot } from './workspace-context.ts';
import { FORBIDDEN_DUMP_KEYS, NotPassedOnError, readQuickJsLength } from '../quickjs-values.ts';
import type { QuickJsVmSession } from './quickjs-bridge.ts';
import {
  PluginTierRefusalError,
  type PluginCapability,
  type PluginTrustTier,
} from './trust.ts';
import {
  ALLOWED_PLUGIN_FETCH_METHODS,
  FORBIDDEN_PLUGIN_FETCH_HEADERS,
  MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FETCH_BYTES,
  MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FS_BYTES,
  MAX_PLUGIN_STORAGE_KEY_CHARS,
  MAX_PLUGIN_STORAGE_KEYS_PER_PLUGIN,
  MAX_PLUGIN_STORAGE_TOTAL_BYTES_PER_PLUGIN,
  MAX_PLUGIN_STORAGE_VALUE_BYTES,
  MAX_SANDBOX_CONCURRENT_HOST_CALLS,
  MAX_SANDBOX_CONCURRENT_UI_PROMPTS,
  MAX_SANDBOX_EVENT_DEPTH,
  MAX_SANDBOX_EVENT_NAME_CHARS,
  MAX_SANDBOX_EVENTS_PER_WINDOW,
  MAX_SANDBOX_HOST_CALLS_PER_WINDOW,
  MAX_SANDBOX_PENDING_EVENTS,
  MAX_SANDBOX_UI_PROMPTS_PER_WINDOW,
  SANDBOX_EVENT_WINDOW_MS,
  SANDBOX_HOST_CALL_WINDOW_MS,
  SANDBOX_UI_PROMPT_WINDOW_MS,
  isPluginEventEmissionAllowed,
  tooLargeForPlugin,
  type LoadLimitedPluginOptions,
  type PluginHostExecOptions,
  type PluginHostFetchInit,
} from './validators.ts';

export function attachPluginHostApis(
  vm: QuickJsVmSession,
  apiObj: QuickJSHandle,
  options: LoadLimitedPluginOptions,
  grantedSet: ReadonlySet<PluginCapability>,
  dispatchLocalEvent: (eventName: string, payload: unknown, inheritedDepth?: number) => Promise<void>,
  localEventDepthStore: AsyncLocalStorage<number>,
): void {
  const { ctx } = vm;
  let localPendingEvents = 0;
  let localEventWindowStartMs = 0;
  let localEventWindowCount = 0;
  let uiPromptWindowStartMs = 0;
  let uiPromptWindowCount = 0;
  let hostCallWindowStartMs = 0;
  let hostCallWindowCount = 0;

  vm.attachFn(apiObj, 'emitEvent', (nameH, payloadH) => {
    if (vm.isDisposed() || vm.isCpuQuarantined() || vm.isHostOom()) {
      return vm.rejectPromiseWithError(new Error(vm.getCpuQuarantineReason() ?? `Plugin "${options.pluginId}" is disposed`));
    }
    const eventName = vm.readTrimmedString(nameH);
    if (!eventName) {
      return vm.rejectPromiseWithError(new Error('emitEvent requires a non-empty eventName'));
    }
    if (eventName.length > MAX_SANDBOX_EVENT_NAME_CHARS) {
      return vm.rejectPromiseWithError(new Error(`Event name exceeds maximum length (${MAX_SANDBOX_EVENT_NAME_CHARS} chars)`));
    }
    const emitCheck = isPluginEventEmissionAllowed(eventName, options.trustTier);
    if (!emitCheck.allowed) {
      if (options.trustTier !== 'trusted' && eventName !== '*') {
        return vm.rejectPromiseWithError(
          new PluginTierRefusalError(
            emitCheck.reason ?? `Plugin "${options.pluginId}" is not permitted to emit event "${eventName.slice(0, 64)}".`,
            'events:emit',
            'trusted',
          ),
        );
      }
      return vm.rejectPromiseWithError(
        new Error(emitCheck.reason ?? `Plugin "${options.pluginId}" is not permitted to emit event "${eventName.slice(0, 64)}".`),
      );
    }
    if (localPendingEvents >= MAX_SANDBOX_PENDING_EVENTS) {
      return vm.rejectPromiseWithError(
        new Error(`Plugin "${options.pluginId}" exceeded max pending events (${MAX_SANDBOX_PENDING_EVENTS})`),
      );
    }
    const now = Date.now();
    if (now - localEventWindowStartMs >= SANDBOX_EVENT_WINDOW_MS) {
      localEventWindowStartMs = now;
      localEventWindowCount = 0;
    }
    if (localEventWindowCount >= MAX_SANDBOX_EVENTS_PER_WINDOW) {
      return vm.rejectPromiseWithError(
        new Error(
          `Plugin "${options.pluginId}" exceeded event emission rate limit (${MAX_SANDBOX_EVENTS_PER_WINDOW} events per ${SANDBOX_EVENT_WINDOW_MS}ms)`,
        ),
      );
    }

    // Reserve depth & pending slot SYNCHRONOUSLY BEFORE scheduling the microtask so
    // fire-and-forget microtask event loops cannot reset depth/pending back to 0.
    let hostReservation: { readonly inheritedDepth: number; readonly release: () => void } | undefined;
    const inheritedLocalDepth = (localEventDepthStore.getStore() ?? 0) + 1;
    if (options.host?.reserveEventEmit) {
      try {
        hostReservation = options.host.reserveEventEmit(eventName);
      } catch (err) {
        return vm.rejectPromiseWithError(err);
      }
    } else if (inheritedLocalDepth > MAX_SANDBOX_EVENT_DEPTH) {
      return vm.rejectPromiseWithError(
        new Error(`Plugin "${options.pluginId}" event dispatch depth limit (${MAX_SANDBOX_EVENT_DEPTH}) exceeded`),
      );
    }

    let scheduled = false;
    let deferred: QuickJSDeferredPromise | undefined;
    let localPendingIncremented = false;
    try {
      const payload = payloadH ? vm.dumpVm(payloadH) : undefined;
      const checkedDeferred = vm.newCheckedPromise();
      if (!checkedDeferred) {
        hostReservation?.release();
        return ctx.undefined;
      }
      deferred = checkedDeferred;
      vm.registerPendingDeferred(deferred, undefined);
      localPendingEvents += 1;
      localPendingIncremented = true;
      localEventWindowCount += 1;

      const activeDeferred = deferred;
      const settleRejectArmed = (err: unknown): void => {
        const msg = err instanceof Error ? err.message : String(err);
        const eh = err instanceof PluginTierRefusalError
          ? vm.stampRefusal(err)
          : vm.newSafeError(msg);
        if (eh) {
          try {
            activeDeferred.reject(eh);
          } catch {
            try { activeDeferred.dispose(); } catch { /* disposed or OOM */ }
          } finally {
            eh.dispose();
          }
          return;
        }
        try {
          activeDeferred.reject(ctx.undefined);
        } catch {
          try { activeDeferred.dispose(); } catch { /* disposed or OOM */ }
        }
      };

      void Promise.resolve()
        .then(async () => {
          if (vm.isDisposed() || vm.isCpuQuarantined()) return;
          if (options.host?.onEventEmitted) {
            await options.host.onEventEmitted(
              eventName,
              payload,
              hostReservation
                ? { inheritedDepth: hostReservation.inheritedDepth, preReservedPending: true }
                : undefined,
            );
          } else {
            await dispatchLocalEvent(eventName, payload, inheritedLocalDepth);
          }
        })
        .then(
          () => {
            if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(activeDeferred)) return;
            vm.runSettledVmStep(() => {
              if (!vm.deletePendingDeferred(activeDeferred)) return;
              try {
                activeDeferred.resolve(ctx.undefined);
              } catch (err) {
                settleRejectArmed(err);
              }
            });
          },
          (err: unknown) => {
            if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(activeDeferred)) return;
            vm.runSettledVmStep(() => {
              if (!vm.deletePendingDeferred(activeDeferred)) return;
              settleRejectArmed(err);
            });
          },
        )
        .finally(() => {
          localPendingEvents = Math.max(0, localPendingEvents - 1);
          hostReservation?.release();
        });
      scheduled = true;
      return activeDeferred.handle;
    } catch (err) {
      if (!scheduled) {
        if (deferred) {
          vm.deletePendingDeferred(deferred);
          try { deferred.dispose(); } catch { /* disposed or OOM */ }
        }
        if (localPendingIncremented) {
          localPendingEvents = Math.max(0, localPendingEvents - 1);
        }
        hostReservation?.release();
      }
      throw err;
    }
  });

  const uiObj = ctx.newObject();
  try {
    vm.attachFn(uiObj, 'notify', (msgH, lvlH) => {
      const rawLvl = lvlH ? vm.dumpVm(lvlH) : undefined;
      options.host?.ui?.notify?.(
        msgH ? String(vm.dumpVm(msgH) ?? '') : '',
        rawLvl === undefined || rawLvl === null ? undefined : String(rawLvl),
      );
    });
    vm.attachFn(uiObj, 'setStatus', (kH, tH) => {
      options.host?.ui?.setStatus?.(
        kH ? String(vm.dumpVm(kH)) : '',
        tH ? String(vm.dumpVm(tH)) : '',
      );
    });
    vm.attachFn(uiObj, 'setWidget', (idH, contentH) => {
      options.host?.ui?.setWidget?.(
        idH ? String(vm.dumpVm(idH)) : '',
        contentH ? String(vm.dumpVm(contentH)) : '',
      );
    });
    const bridgeAsyncUi = (
      name: string,
      fn: (...fnArgs: QuickJSHandle[]) => Promise<unknown>,
    ): void => {
      vm.attachFn(uiObj, name, (...fnArgs) => {
        if (vm.isDisposed() || vm.isCpuQuarantined() || vm.isHostOom()) {
          return vm.returnSafeError(vm.getCpuQuarantineReason() ?? `Plugin "${options.pluginId}" is disposed`);
        }
        if (vm.getActiveUiPromptWaits() >= MAX_SANDBOX_CONCURRENT_UI_PROMPTS) {
          return vm.rejectPromiseWithError(
            new Error(
              `Plugin "${options.pluginId}" exceeded concurrent UI prompt limit (${MAX_SANDBOX_CONCURRENT_UI_PROMPTS}).`,
            ),
          );
        }
        const now = Date.now();
        if (now - uiPromptWindowStartMs >= SANDBOX_UI_PROMPT_WINDOW_MS) {
          uiPromptWindowStartMs = now;
          uiPromptWindowCount = 0;
        }
        if (uiPromptWindowCount >= MAX_SANDBOX_UI_PROMPTS_PER_WINDOW) {
          return vm.rejectPromiseWithError(
            new Error(
              `Plugin "${options.pluginId}" exceeded UI prompt rate limit (${MAX_SANDBOX_UI_PROMPTS_PER_WINDOW} prompts per ${SANDBOX_UI_PROMPT_WINDOW_MS}ms).`,
            ),
          );
        }
        const deferred = vm.newCheckedPromise();
        if (!deferred) {
          return ctx.undefined;
        }
        uiPromptWindowCount += 1;
        const endUiWait = vm.beginUiPromptWait();
        vm.registerPendingDeferred(deferred, endUiWait);
        const settleRejectArmed = (err: unknown): void => {
          const msg = err instanceof Error ? err.message : String(err);
          const eh = vm.newSafeError(msg);
          if (eh) {
            try {
              deferred.reject(eh);
            } catch {
              try { deferred.dispose(); } catch { /* disposed or OOM */ }
            } finally {
              eh.dispose();
            }
            return;
          }
          try {
            deferred.reject(ctx.undefined);
          } catch {
            try { deferred.dispose(); } catch { /* disposed or OOM */ }
          }
        };
        let hostPromise: Promise<unknown>;
        try {
          hostPromise = fn(...fnArgs);
        } catch (err) {
          endUiWait();
          if (vm.deletePendingDeferred(deferred)) {
            settleRejectArmed(err);
          }
          return deferred.handle;
        }
        void hostPromise
          .then((val) => {
            endUiWait();
            if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(deferred)) return;
            vm.runSettledVmStep(() => {
              if (!vm.deletePendingDeferred(deferred)) return;
              try {
                const h = vm.toQuickJsValue(val);
                try {
                  deferred.resolve(h);
                } finally {
                  h.dispose();
                }
              } catch (err) {
                settleRejectArmed(err);
              }
            });
          })
          .catch((err: unknown) => {
            endUiWait();
            if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(deferred)) return;
            vm.runSettledVmStep(() => {
              if (!vm.deletePendingDeferred(deferred)) return;
              settleRejectArmed(err);
            });
          });
        return deferred.handle;
      });
    };
    bridgeAsyncUi('select', async (promptH, choicesH) => {
      const prompt = promptH ? String(vm.dumpVm(promptH)) : '';
      const rawChoices = choicesH ? vm.dumpVm(choicesH) : [];
      const choices = Array.isArray(rawChoices) ? rawChoices.map(String) : [];
      return options.host?.ui?.select ? options.host.ui.select(prompt, choices) : undefined;
    });
    bridgeAsyncUi('confirm', async (promptH) => {
      const prompt = promptH ? String(vm.dumpVm(promptH)) : '';
      return options.host?.ui?.confirm ? options.host.ui.confirm(prompt) : false;
    });
    bridgeAsyncUi('input', async (promptH) => {
      const prompt = promptH ? String(vm.dumpVm(promptH)) : '';
      return options.host?.ui?.input ? options.host.ui.input(prompt) : undefined;
    });
    ctx.setProp(apiObj, 'ui', uiObj);
  } finally {
    uiObj.dispose();
  }

  // Guarded Host I/O Bridges (`api.fs`, `api.fetch`, `api.exec`) with strict capability & tier enforcement
  const bridgeAsyncHost = (
    target: QuickJSHandle,
    name: string,
    prepare: (...fnArgs: QuickJSHandle[]) => () => Promise<unknown>,
  ): void => {
    vm.attachFn(target, name, (...fnArgs) => {
      if (vm.isDisposed() || vm.isCpuQuarantined() || vm.isHostOom()) {
        return vm.returnSafeError(vm.getCpuQuarantineReason() ?? `Plugin "${options.pluginId}" is disposed`);
      }
      if (vm.getActiveHostIoWaits() >= MAX_SANDBOX_CONCURRENT_HOST_CALLS) {
        return vm.rejectPromiseWithError(
          new Error(
            `Plugin "${options.pluginId}" exceeded concurrent host call limit (${MAX_SANDBOX_CONCURRENT_HOST_CALLS}).`,
          ),
        );
      }
      const now = Date.now();
      if (now - hostCallWindowStartMs >= SANDBOX_HOST_CALL_WINDOW_MS) {
        hostCallWindowStartMs = now;
        hostCallWindowCount = 0;
      }
      if (hostCallWindowCount >= MAX_SANDBOX_HOST_CALLS_PER_WINDOW) {
        return vm.rejectPromiseWithError(
          new Error(
            `Plugin "${options.pluginId}" exceeded host call rate limit (${MAX_SANDBOX_HOST_CALLS_PER_WINDOW} calls per ${SANDBOX_HOST_CALL_WINDOW_MS}ms).`,
          ),
        );
      }
      let run: () => Promise<unknown>;
      try {
        run = prepare(...fnArgs);
      } catch (err) {
        return vm.rejectPromiseWithError(err);
      }
      const deferred = vm.newCheckedPromise();
      if (!deferred) {
        return ctx.undefined;
      }
      hostCallWindowCount += 1;
      const endHostIoWait = vm.beginHostIoWait();
      vm.registerPendingDeferred(deferred, endHostIoWait);
      const settleRejectArmed = (err: unknown): void => {
        const eh = err instanceof PluginTierRefusalError
          ? vm.stampRefusal(err)
          : vm.newSafeError(err instanceof Error ? err.message : String(err));
        if (eh) {
          try {
            deferred.reject(eh);
          } catch {
            try { deferred.dispose(); } catch { /* disposed or OOM */ }
          } finally {
            eh.dispose();
          }
          return;
        }
        try {
          deferred.reject(ctx.undefined);
        } catch {
          try { deferred.dispose(); } catch { /* disposed or OOM */ }
        }
      };
      void Promise.resolve()
        .then(() => {
          if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(deferred)) {
            return undefined;
          }
          return run();
        })
        .then((val) => {
          endHostIoWait();
          if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(deferred)) return;
          vm.runSettledVmStep(() => {
            if (!vm.deletePendingDeferred(deferred)) return;
            try {
              const h = vm.toQuickJsValue(val);
              try {
                deferred.resolve(h);
              } finally {
                h.dispose();
              }
            } catch (err) {
              // A plugin that was stopped hears nothing any more
              settleRejectArmed(err instanceof NotPassedOnError ? tooLargeForPlugin('The answer') : err);
            }
          });
        })
        .catch((err: unknown) => {
          endHostIoWait();
          if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(deferred)) return;
          vm.runSettledVmStep(() => {
            if (!vm.deletePendingDeferred(deferred)) return;
            settleRejectArmed(err);
          });
        });
      return deferred.handle;
    });
  };

  const resolveAllowedWorkspaceRoot = (): string | undefined => {
    const scoped = getActivePluginWorkspaceRoot();
    if (scoped !== undefined) return scoped;
    const live = options.getWorkspaceRoot?.();
    if (typeof live === 'string' && live.trim().length > 0) return live.trim();
    return options.workspaceRoot;
  };

  const checkAllowedPath = (
    relPath: string,
    capability: 'filesystem.read' | 'filesystem.write' = 'filesystem.read',
  ): string =>
    assertPluginAllowedPath(
      options.pluginId,
      relPath,
      options.allowedPaths,
      options.trustTier,
      capability,
      resolveAllowedWorkspaceRoot(),
    );

  const checkAllowedDomain = (rawUrl: string): void => {
    assertPluginAllowedDomain(options.pluginId, rawUrl, options.allowedDomains);
  };

  const assertHostCap = (cap: PluginCapability, requiredTier: PluginTrustTier): void => {
    if (requiredTier === 'trusted' && options.trustTier !== 'trusted') {
      throw new PluginTierRefusalError(
        `Plugin "${options.pluginId}" requires "trusted" tier for capability "${cap}" (current tier: ${options.trustTier}).`,
        cap,
        'trusted',
      );
    }
    if (!grantedSet.has(cap)) {
      throw new PluginTierRefusalError(
        `Plugin "${options.pluginId}" lacks capability "${cap}" (tier: ${options.trustTier}).`,
        cap,
        requiredTier,
      );
    }
  };

  // Plugin-scoped persistent KV storage (`api.storage.{get,set,delete,list}`)
  const fallbackKv = new Map<string, { readonly json: string; readonly bytes: number }>();
  let fallbackKvTotalBytes = 0;
  const validateStorageKey = (keyH: QuickJSHandle | undefined, op: string): string => {
    const rawKey = keyH ? vm.dumpVm(keyH) : undefined;
    if (
      typeof rawKey !== 'string'
      || rawKey.length === 0
      || rawKey.length > MAX_PLUGIN_STORAGE_KEY_CHARS
      || rawKey.includes('\0')
    ) {
      throw new Error(
        `api.storage.${op} requires a non-empty key string (<= ${MAX_PLUGIN_STORAGE_KEY_CHARS} chars, no NUL bytes)`,
      );
    }
    return rawKey;
  };

  const storageObj = ctx.newObject();
  try {
    bridgeAsyncHost(storageObj, 'get', (keyH) => {
      const key = validateStorageKey(keyH, 'get');
      const handler = options.host?.hostStorageGet;
      if (handler) {
        return async () => handler(options.pluginId, key);
      }
      return async () => {
        const hit = fallbackKv.get(key);
        return hit ? parseJsonExactly(hit.json) : undefined;
      };
    });

    bridgeAsyncHost(storageObj, 'set', (keyH, valH) => {
      const key = validateStorageKey(keyH, 'set');
      const dumped = valH ? vm.takeVm(valH) : undefined;
      if (dumped === undefined) {
        throw new Error('api.storage.set value cannot be undefined (use delete() to remove a key)');
      }
      let serialized: string;
      try {
        const json = JSON.stringify(dumped);
        if (typeof json !== 'string') {
          throw new Error('value is not JSON-serializable');
        }
        serialized = json;
      } catch (err) {
        throw new Error(`api.storage.set value must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`);
      }
      const valueBytes = Buffer.byteLength(serialized, 'utf8');
      if (valueBytes > MAX_PLUGIN_STORAGE_VALUE_BYTES) {
        throw new Error(`api.storage.set value for "${key}" exceeds ${MAX_PLUGIN_STORAGE_VALUE_BYTES} byte limit`);
      }
      const parsedValue = parseJsonExactly(serialized);
      const handler = options.host?.hostStorageSet;
      if (handler) {
        return async () => {
          await handler(options.pluginId, key, parsedValue);
        };
      }
      return async () => {
        const prev = fallbackKv.get(key);
        if (!prev && fallbackKv.size >= MAX_PLUGIN_STORAGE_KEYS_PER_PLUGIN) {
          throw new Error(
            `Plugin "${options.pluginId}" exceeded maximum storage key limit (${MAX_PLUGIN_STORAGE_KEYS_PER_PLUGIN} keys)`,
          );
        }
        const nextTotal = fallbackKvTotalBytes - (prev?.bytes ?? 0) + valueBytes;
        if (nextTotal > MAX_PLUGIN_STORAGE_TOTAL_BYTES_PER_PLUGIN) {
          throw new Error(
            `Plugin "${options.pluginId}" exceeded maximum total storage quota (${MAX_PLUGIN_STORAGE_TOTAL_BYTES_PER_PLUGIN} bytes)`,
          );
        }
        fallbackKv.set(key, { json: serialized, bytes: valueBytes });
        fallbackKvTotalBytes = nextTotal;
      };
    });

    bridgeAsyncHost(storageObj, 'delete', (keyH) => {
      const key = validateStorageKey(keyH, 'delete');
      const handler = options.host?.hostStorageDelete;
      if (handler) {
        return async () => Boolean(await handler(options.pluginId, key));
      }
      return async () => {
        const prev = fallbackKv.get(key);
        if (!prev) return false;
        fallbackKv.delete(key);
        fallbackKvTotalBytes = Math.max(0, fallbackKvTotalBytes - prev.bytes);
        return true;
      };
    });

    bridgeAsyncHost(storageObj, 'list', (prefixH) => {
      const rawPrefix = prefixH ? vm.dumpVm(prefixH) : undefined;
      if (rawPrefix !== undefined && rawPrefix !== null) {
        if (
          typeof rawPrefix !== 'string'
          || rawPrefix.length > MAX_PLUGIN_STORAGE_KEY_CHARS
          || rawPrefix.includes('\0')
        ) {
          throw new Error(
            `api.storage.list prefix must be a string (<= ${MAX_PLUGIN_STORAGE_KEY_CHARS} chars, no NUL bytes)`,
          );
        }
      }
      const prefix = typeof rawPrefix === 'string' && rawPrefix.length > 0 ? rawPrefix : undefined;
      const handler = options.host?.hostStorageList;
      if (handler) {
        return async () => [...(await handler(options.pluginId, prefix))];
      }
      return async () => {
        const keys = [...fallbackKv.keys()].sort();
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      };
    });

    ctx.setProp(apiObj, 'storage', storageObj);
  } finally {
    storageObj.dispose();
  }

  const fsObj = ctx.newObject();
  try {
    bridgeAsyncHost(fsObj, 'readText', (relPathH) => {
      assertHostCap('filesystem.read', 'untrusted');
      const rawPath = relPathH ? vm.dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.readText requires a non-empty relative path string');
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.read');
      const handler = options.host?.hostFsRead;
      if (!handler) {
        throw new Error('Host filesystem read bridge is not configured');
      }
      return async () => handler(options.pluginId, relPath);
    });

    bridgeAsyncHost(fsObj, 'writeText', (relPathH, contentH) => {
      assertHostCap('filesystem.write', 'trusted');
      const rawPath = relPathH ? vm.dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.writeText requires a non-empty relative path string');
      }
      if (!contentH || ctx.typeof(contentH) !== 'string') {
        throw new Error('api.fs.writeText requires a string content argument');
      }
      const contentLen = readQuickJsLength(ctx, contentH);
      if (contentLen > MAX_PLUGIN_HOST_FS_BYTES) {
        throw new Error(`api.fs.writeText content exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte limit`);
      }
      const rawContent = vm.takeVm(contentH);
      if (typeof rawContent !== 'string') {
        throw new Error('api.fs.writeText requires a string content argument');
      }
      if (Buffer.byteLength(rawContent, 'utf8') > MAX_PLUGIN_HOST_FS_BYTES) {
        throw new Error(`api.fs.writeText content exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte limit`);
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.write');
      const handler = options.host?.hostFsWrite;
      if (!handler) {
        throw new Error('Host filesystem write bridge is not configured');
      }
      return async () => {
        await handler(options.pluginId, relPath, rawContent);
      };
    });

    bridgeAsyncHost(fsObj, 'listDir', (relPathH) => {
      assertHostCap('filesystem.read', 'untrusted');
      const rawPath = relPathH ? vm.dumpVm(relPathH) : undefined;
      if (rawPath !== undefined && rawPath !== null && (typeof rawPath !== 'string' || rawPath.includes('\0'))) {
        throw new Error('api.fs.listDir path must be a string when provided');
      }
      const trimmedPath = typeof rawPath === 'string' && rawPath.trim().length > 0 ? rawPath.trim() : undefined;
      const normalizedPath = checkAllowedPath(trimmedPath ?? '.', 'filesystem.read');
      const relPath = trimmedPath === undefined || normalizedPath === '.' ? undefined : normalizedPath;
      const handler = options.host?.hostFsListDir;
      if (!handler) {
        throw new Error('Host filesystem listDir bridge is not configured');
      }
      return async () => [...(await handler(options.pluginId, relPath))];
    });

    bridgeAsyncHost(fsObj, 'exists', (relPathH) => {
      assertHostCap('filesystem.read', 'untrusted');
      const rawPath = relPathH ? vm.dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.exists requires a non-empty relative path string');
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.read');
      const handler = options.host?.hostFsExists;
      if (!handler) {
        throw new Error('Host filesystem exists bridge is not configured');
      }
      return async () => Boolean(await handler(options.pluginId, relPath));
    });

    ctx.setProp(apiObj, 'fs', fsObj);
  } finally {
    fsObj.dispose();
  }

  bridgeAsyncHost(apiObj, 'fetch', (urlH, initH) => {
    assertHostCap('network.outbound', 'trusted');
    const rawUrl = urlH ? vm.dumpVm(urlH) : undefined;
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || /[\r\n\0]/.test(rawUrl)) {
      throw new Error('api.fetch requires a non-empty URL string');
    }
    const url = rawUrl.trim();
    assertNoUnconsumedSecretRefs({ url }, `plugin "${options.pluginId}" fetch request`);
    const safeUrl = assertSafePublicHttpUrl(url).toString();
    checkAllowedDomain(url);
    checkAllowedDomain(safeUrl);
    let fetchInit: PluginHostFetchInit | undefined;
    if (vm.isNonNullObject(initH)) {
      const bodyPropH = ctx.getProp(initH, 'body');
      try {
        if (ctx.typeof(bodyPropH) === 'string' && readQuickJsLength(ctx, bodyPropH) > MAX_PLUGIN_HOST_FETCH_BYTES) {
          throw new Error(`api.fetch request body exceeds ${MAX_PLUGIN_HOST_FETCH_BYTES} byte limit`);
        }
      } finally {
        bodyPropH.dispose();
      }
      const dumped = vm.takeVm(initH);
      if (dumped && typeof dumped === 'object' && !Array.isArray(dumped)) {
        const rec = dumped as Record<string, unknown>;
        assertNoUnconsumedSecretRefs(
          { url: safeUrl, headers: rec['headers'], body: rec['body'] },
          `plugin "${options.pluginId}" fetch request`,
        );
        let safeHeaders: Record<string, string> | undefined;
        if (rec['headers'] && typeof rec['headers'] === 'object' && !Array.isArray(rec['headers'])) {
          safeHeaders = {};
          for (const [k, v] of Object.entries(rec['headers'] as Record<string, unknown>)) {
            if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
            const trimmedKey = k.trim();
            const lowerKey = trimmedKey.toLowerCase();
            if (!trimmedKey || FORBIDDEN_PLUGIN_FETCH_HEADERS.has(lowerKey) || /[\r\n\0]/.test(trimmedKey)) {
              continue;
            }
            if (typeof v === 'string' && !/[\r\n\0]/.test(v)) {
              safeHeaders[trimmedKey] = v;
            }
          }
        }
        let method: string | undefined;
        if (rec['method'] !== undefined) {
          if (typeof rec['method'] !== 'string' || /[\r\n\0]/.test(rec['method'])) {
            throw new Error('Unsupported api.fetch HTTP method.');
          }
          const normalizedMethod = rec['method'].trim().toUpperCase();
          if (!normalizedMethod || !ALLOWED_PLUGIN_FETCH_METHODS.has(normalizedMethod)) {
            throw new Error(`Unsupported api.fetch HTTP method "${normalizedMethod}".`);
          }
          method = normalizedMethod;
        }
        const body = typeof rec['body'] === 'string' ? rec['body'] : undefined;
        if (body !== undefined && Buffer.byteLength(body, 'utf8') > MAX_PLUGIN_HOST_FETCH_BYTES) {
          throw new Error(`api.fetch request body exceeds ${MAX_PLUGIN_HOST_FETCH_BYTES} byte limit`);
        }
        const timeoutMs = typeof rec['timeoutMs'] === 'number' && Number.isFinite(rec['timeoutMs']) && rec['timeoutMs'] > 0
          ? Math.min(MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS, Math.max(100, Math.floor(rec['timeoutMs'])))
          : undefined;
        fetchInit = {
          ...(method !== undefined ? { method } : {}),
          ...(safeHeaders !== undefined ? { headers: safeHeaders } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
      }
    }
    if (options.allowedDomains && options.allowedDomains.length > 0) {
      fetchInit = {
        ...(fetchInit ?? {}),
        allowedDomains: options.allowedDomains,
      };
    }
    const handler = options.host?.hostFetch;
    if (!handler) {
      throw new Error('Host outbound fetch bridge is not configured');
    }
    return async () => handler(options.pluginId, safeUrl, fetchInit);
  });

  bridgeAsyncHost(apiObj, 'exec', (commandH, argsH, optsH) => {
    assertHostCap('shell.exec', 'trusted');
    const rawCommand = commandH ? vm.dumpVm(commandH) : undefined;
    if (typeof rawCommand !== 'string' || !rawCommand.trim() || rawCommand.includes('\0')) {
      throw new Error('api.exec requires a non-empty command string');
    }
    const command = rawCommand.trim();
    let execArgs: string[] | undefined;
    if (argsH && ctx.typeof(argsH) !== 'undefined' && !ctx.sameValue(argsH, ctx.null)) {
      const dumpedArgs = vm.takeVm(argsH);
      if (!Array.isArray(dumpedArgs)) {
        throw new Error('api.exec args must be an array of strings when provided');
      }
      execArgs = [];
      for (const a of dumpedArgs) {
        if (typeof a !== 'string' || a.includes('\0')) {
          throw new Error('api.exec args entries must be strings without NUL bytes');
        }
        execArgs.push(a);
      }
    }
    let execOpts: PluginHostExecOptions | undefined;
    if (vm.isNonNullObject(optsH)) {
      const dumpedOpts = vm.dumpVm(optsH);
      if (dumpedOpts && typeof dumpedOpts === 'object' && !Array.isArray(dumpedOpts)) {
        const rec = dumpedOpts as Record<string, unknown>;
        const cwd = typeof rec['cwd'] === 'string' && rec['cwd'].trim() && !rec['cwd'].includes('\0')
          ? rec['cwd'].trim()
          : undefined;
        const timeoutMs = typeof rec['timeoutMs'] === 'number' && Number.isFinite(rec['timeoutMs']) && rec['timeoutMs'] > 0
          ? Math.min(MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS, Math.max(100, Math.floor(rec['timeoutMs'])))
          : undefined;
        const readOnlyCwd = rec['readOnlyCwd'] === true ? true : undefined;
        const isolateNetwork = rec['isolateNetwork'] === true ? true : undefined;
        const requireOsContainment = rec['requireOsContainment'] === true ? true : undefined;
        execOpts = {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(readOnlyCwd ? { readOnlyCwd: true } : {}),
          ...(isolateNetwork ? { isolateNetwork: true } : {}),
          ...(requireOsContainment ? { requireOsContainment: true } : {}),
        };
      }
    }
    const handler = options.host?.hostExec;
    if (!handler) {
      throw new Error('Host exec bridge is not configured');
    }
    return async () => handler(options.pluginId, command, execArgs, execOpts);
  });
}
