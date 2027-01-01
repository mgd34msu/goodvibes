import type { AsyncLocalStorage } from 'node:async_hooks';
import type { QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';
import { MAX_PLUGIN_QUESTION_CHARS, shownPluginText } from '@goodvibes/contracts';
import { isLongNumber, parseJsonExactly, toScriptValue } from '@goodvibes/redaction';
import { assertSafePublicHttpUrl } from '@goodvibes/sandbox';
import {
  assertPluginAllowedDomain,
  assertPluginAllowedPath,
} from './path-domain-guard.ts';
import { Pace, readIntoRoom, stopOfPluginCall, stopsOfPlugin, Turns, weightOf, type PluginHostCall } from './host-calls.ts';
import { getActivePluginWorkspaceRoot } from './workspace-context.ts';
import { NotPassedOnError } from '../quickjs-values.ts';
import { textOfValue } from '../script-texts.ts';
import type { QuickJsVmSession } from './quickjs-bridge.ts';
import {
  PluginTierRefusalError,
  type PluginCapability,
  type PluginTrustTier,
} from './trust.ts';
import {
  ALLOWED_PLUGIN_FETCH_METHODS,
  FORBIDDEN_PLUGIN_FETCH_HEADERS,
  MAX_PLUGIN_CALLS_AT_ONCE,
  MAX_PLUGIN_EVENTS_IN_A_SECOND,
  MAX_PLUGIN_QUESTIONS_AT_ONCE,
  MAX_PLUGIN_QUESTIONS_IN_A_SECOND,
  MAX_PLUGIN_SCREEN_KEY_CHARS,
  MAX_PLUGIN_STORAGE_KEY_CHARS,
  MAX_SANDBOX_EVENT_DEPTH,
  MAX_SANDBOX_EVENT_NAME_CHARS,
  bytesOfText,
  isPluginEventEmissionAllowed,
  pluginIsEnding,
  timeLimit,
  tooLargeForPlugin,
  type LoadLimitedPluginOptions,
  type PluginHostExecOptions,
  type PluginHostFetchInit,
} from './validators.ts';
import { ValuesInMemory } from './memory-storage.ts';

/** From here on, a value that a plugin stores goes as bytes, and is written in pieces. */
const LARGE_VALUE_CHARS = 64 * 1024;

/** The headers of a plugin's request, in either form that `fetch` takes: an object or pairs. Undefined for anything else. */
function byName(headers: unknown): ReadonlyArray<readonly [string, unknown]> | undefined {
  if (headers === undefined || headers === null) return [];
  if (Array.isArray(headers)) {
    return headers.every((pair: unknown): pair is [string, unknown] => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string') ? headers : undefined;
  }
  return typeof headers === 'object' ? Object.entries(headers) : undefined;
}

export function attachPluginHostApis(
  vm: QuickJsVmSession,
  apiObj: QuickJSHandle,
  options: LoadLimitedPluginOptions,
  grantedSet: ReadonlySet<PluginCapability>,
  dispatchLocalEvent: (eventName: string, payload: unknown, inheritedDepth?: number) => Promise<void>,
  localEventDepthStore: AsyncLocalStorage<number>,
): void {
  const { ctx } = vm;
  const eventPace = new Pace(MAX_PLUGIN_EVENTS_IN_A_SECOND);
  const refusalPace = new Pace(MAX_PLUGIN_EVENTS_IN_A_SECOND);
  /**
   * What ends a call that begins now. When its waiter has stopped it before, it is refused, but not at once each time: a
   * script that catches the refusal and asks again and again would do nothing else, until the whole plugin is stopped for it.
   */
  const stopsOfCall = async (end: AbortSignal): Promise<readonly AbortSignal[]> => {
    const stops = stopsOfPlugin(end);
    if (stops.some(({ aborted }) => aborted)) await refusalPace.wait([vm.ended.signal]);
    return stops;
  };
  // A program can run for as long as it likes, and must not keep the plugin from its files meanwhile
  const turns = { file: new Turns(MAX_PLUGIN_CALLS_AT_ONCE), request: new Turns(MAX_PLUGIN_CALLS_AT_ONCE), program: new Turns(MAX_PLUGIN_CALLS_AT_ONCE) };

  const reject = (deferred: QuickJSDeferredPromise, err: unknown): void => {
    const errorH = err instanceof PluginTierRefusalError
      ? vm.stampRefusal(err)
      : vm.newSafeError(err instanceof Error ? err.message : String(err));
    try {
      deferred.reject(errorH ?? ctx.undefined);
    } catch {
      try { deferred.dispose(); } catch { /* disposed or OOM */ }
    } finally {
      errorH?.dispose();
    }
  };
  const resolve = (deferred: QuickJSDeferredPromise, value: unknown): void => {
    let valueH: QuickJSHandle;
    try {
      valueH = vm.toQuickJsValue(value);
    } catch (err) {
      throw err instanceof NotPassedOnError ? tooLargeForPlugin('The answer') : err;
    }
    try {
      deferred.resolve(valueH);
    } finally {
      valueH.dispose();
    }
  };
  /** Tells the script how something ended that it waits for. A plugin that was stopped hears nothing any more. */
  const settle = (deferred: QuickJSDeferredPromise, step: () => void): void => {
    if (vm.isDisposed() || vm.isCpuQuarantined() || !vm.hasPendingDeferred(deferred)) return;
    vm.runSettledVmStep(() => {
      if (!vm.deletePendingDeferred(deferred)) return;
      try {
        step();
      } catch (err) {
        reject(deferred, err);
      }
    });
  };

  /**
   * Refuses what an ending plugin can't do any more. Not at once either, and the waiting counts as the script's own time, so
   * that one that asks on and on ends as well.
   */
  const refuseEnding = (): QuickJSHandle => {
    const deferred = vm.newCheckedPromise();
    if (!deferred) return ctx.undefined;
    vm.registerPendingDeferred(deferred);
    void refusalPace.wait([vm.ended.signal]).then(
      () => settle(deferred, () => reject(deferred, pluginIsEnding(options.pluginId))),
      () => {},
    );
    return deferred.handle;
  };

  vm.attachFn(apiObj, 'emitEvent', (nameH, payloadH) => {
    if (vm.isDisposed() || vm.isCpuQuarantined() || vm.isHostOom()) {
      return vm.rejectPromiseWithError(new Error(vm.getCpuQuarantineReason() ?? `Plugin "${options.pluginId}" is disposed`));
    }
    if (vm.leaving.signal.aborted) return refuseEnding();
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

    // Take the depth SYNCHRONOUSLY BEFORE scheduling the microtask so
    // fire-and-forget microtask event loops cannot reset it back to 0.
    let hostReservation: { readonly inheritedDepth: number } | undefined;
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
    let endWait: (() => void) | undefined;
    let bytes = 0;
    try {
      const payload = payloadH ? vm.takeSent(payloadH, `The event "${eventName}"`) : undefined;
      bytes = weightOf(payload);
      if (!vm.underWay.take(bytes)) {
        bytes = 0;
        throw tooLargeForPlugin(`The event "${eventName}"`);
      }
      const checkedDeferred = vm.newCheckedPromise();
      if (!checkedDeferred) {
        vm.underWay.giveBack(bytes);
        return ctx.undefined;
      }
      deferred = checkedDeferred;
      const endEventWait = vm.beginWait();
      const over = (): void => {
        endEventWait();
        vm.underWay.giveBack(bytes);
        bytes = 0;
      };
      endWait = over;
      vm.registerPendingDeferred(deferred, over);

      const activeDeferred = deferred;
      void stopsOfCall(vm.leaving.signal)
        .then((stops) => eventPace.wait(stops))
        .then(async () => {
          if (vm.isDisposed() || vm.isCpuQuarantined()) return;
          if (options.host?.onEventEmitted) {
            await options.host.onEventEmitted(eventName, payload, hostReservation);
          } else {
            await dispatchLocalEvent(eventName, payload, inheritedLocalDepth);
          }
        })
        .finally(over)
        .then(
          () => settle(activeDeferred, () => activeDeferred.resolve(ctx.undefined)),
          (err: unknown) => settle(activeDeferred, () => reject(activeDeferred, err)),
        );
      scheduled = true;
      return activeDeferred.handle;
    } catch (err) {
      if (!scheduled) {
        if (deferred) {
          vm.deletePendingDeferred(deferred);
          try { deferred.dispose(); } catch { /* disposed or OOM */ }
        }
        endWait?.();
        vm.underWay.giveBack(bytes);
      }
      return vm.rejectPromiseWithError(err);
    }
  });

  /** What ends calls of a kind. Files and storage are there until the end, for what the plugin saves then. */
  const endOf = (kind: keyof typeof turns): AbortSignal => (kind === 'file' ? vm.ended : vm.leaving).signal;
  const callOfPlugin = (kind: keyof typeof turns): PluginHostCall => ({ signal: stopOfPluginCall(endOf(kind)), underWay: vm.underWay });

  /** The bytes that the call being prepared sends. */
  let bytesTaken = 0;
  /** What leaves the sandbox counts as under way until the call is over, also while the call waits for its turn. */
  const takeRoom = (bytes: number, what: string): void => {
    if (!vm.underWay.take(bytes)) throw tooLargeForPlugin(what);
    bytesTaken += bytes;
  };
  const takeText = (textH: QuickJSHandle, what: string): string => {
    const text = vm.takeText(textH, what);
    takeRoom(Buffer.byteLength(text), what);
    return text;
  };

  /**
   * A function of the plugin that waits for something outside of it. `prepare` reads what the script gives, `run` does the
   * work, and `end` or one of its `stops` ends it.
   */
  const bridgeAsync = (
    target: QuickJSHandle,
    name: string,
    end: AbortSignal,
    prepare: (...fnArgs: QuickJSHandle[]) => (stops: readonly AbortSignal[], isNeeded: () => boolean) => Promise<unknown>,
  ): void => {
    vm.attachFn(target, name, (...fnArgs) => {
      if (vm.isDisposed() || vm.isCpuQuarantined() || vm.isHostOom()) {
        return vm.returnSafeError(vm.getCpuQuarantineReason() ?? `Plugin "${options.pluginId}" is disposed`);
      }
      if (end.aborted) return refuseEnding();
      let run: ReturnType<typeof prepare>;
      const bytesOfOther = bytesTaken;
      bytesTaken = 0;
      let bytes = 0;
      try {
        run = prepare(...fnArgs);
      } catch (err) {
        vm.underWay.giveBack(bytesTaken);
        return vm.rejectPromiseWithError(err);
      } finally {
        bytes = bytesTaken;
        bytesTaken = bytesOfOther;
      }
      const deferred = vm.newCheckedPromise();
      if (!deferred) {
        vm.underWay.giveBack(bytes);
        return ctx.undefined;
      }
      const endWait = vm.beginWait();
      vm.registerPendingDeferred(deferred, endWait);
      const isNeeded = (): boolean => !vm.isDisposed() && !vm.isCpuQuarantined() && vm.hasPendingDeferred(deferred);
      void stopsOfCall(end).then((stops) => run(stops, isNeeded))
        .finally(() => {
          vm.underWay.giveBack(bytes);
          endWait();
        })
        .then(
          (val) => settle(deferred, () => resolve(deferred, val)),
          (err: unknown) => settle(deferred, () => reject(deferred, err)),
        );
      return deferred.handle;
    });
  };

  // Guarded Host I/O Bridges (`api.fs`, `api.fetch`, `api.exec`) with strict capability & tier enforcement
  const bridgeAsyncHost = (
    target: QuickJSHandle,
    name: string,
    kind: keyof typeof turns,
    prepare: (...fnArgs: QuickJSHandle[]) => () => Promise<unknown>,
  ): void => {
    bridgeAsync(target, name, endOf(kind), (...fnArgs) => {
      const run = prepare(...fnArgs);
      return (stops, isNeeded) => turns[kind].take(stops, async () => (isNeeded() ? run() : undefined));
    });
  };

  /** What the plugin shows. A text is whole. */
  const textOf = (valueH: QuickJSHandle | undefined, what: string): string => {
    if (!valueH) return '';
    return ctx.typeof(valueH) === 'string' ? vm.takeText(valueH, what) : textOfValue(vm.dumpShown(valueH) ?? '');
  };
  const keyOf = (keyH: QuickJSHandle | undefined, what: string): string => {
    const key = textOf(keyH, what);
    if (key.length > MAX_PLUGIN_SCREEN_KEY_CHARS) {
      throw new Error(`${what} can have at most ${MAX_PLUGIN_SCREEN_KEY_CHARS} characters, and this one has ${key.length}.`);
    }
    return key;
  };

  const questionTurns = new Turns(MAX_PLUGIN_QUESTIONS_AT_ONCE);
  const questionPace = new Pace(MAX_PLUGIN_QUESTIONS_IN_A_SECOND);
  /** The questions that the plugin can take back, by the key it gave them. */
  const questionsByKey = new Map<string, Set<AbortController>>();
  const readQuestionOptions = (optionsH: QuickJSHandle | undefined): { readonly timeoutMs?: number; readonly key?: string } => {
    if (!vm.isNonNullObject(optionsH)) return {};
    const keyH = ctx.getProp(optionsH, 'key');
    const timeoutH = ctx.getProp(optionsH, 'timeoutMs');
    try {
      const key = keyOf(keyH, 'The key of a question');
      return { ...timeLimit(vm.dumpVm(timeoutH)), ...(key ? { key } : {}) };
    } finally {
      keyH.dispose();
      timeoutH.dispose();
    }
  };
  /**
   * A question that waits for its turn and is then there until it is answered. When it is over in another way, because the
   * plugin took it back, ends or set a time that is up, or because who waits for the plugin has stopped it, the script gets
   * `unanswered`.
   */
  const bridgeQuestion = (
    name: string,
    unanswered: false | undefined,
    prepare: (...fnArgs: QuickJSHandle[]) => {
      readonly prompt: string;
      readonly choices?: readonly string[];
      readonly optionsH: QuickJSHandle | undefined;
      readonly ask: (call: PluginHostCall) => Promise<unknown> | undefined;
    },
  ): void => {
    bridgeAsync(uiObj, name, vm.leaving.signal, (...fnArgs) => {
      const { prompt, choices = [], optionsH, ask } = prepare(...fnArgs);
      const chars = choices.reduce((sum, choice) => sum + choice.length, prompt.length);
      if (chars > MAX_PLUGIN_QUESTION_CHARS) {
        throw new Error(`A question can have at most ${MAX_PLUGIN_QUESTION_CHARS} characters with its choices, and this one has ${chars}.`);
      }
      takeRoom(2 * chars, 'The question');
      const { timeoutMs, key } = readQuestionOptions(optionsH);
      const over = new AbortController();
      const withSameKey = key === undefined ? undefined : questionsByKey.get(key) ?? new Set();
      if (key !== undefined && withSameKey) questionsByKey.set(key, withSameKey.add(over));
      return async (stops, isNeeded) => {
        const ends = [...stops, over.signal];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          for (const stop of stops) stop.throwIfAborted();
          return await questionTurns.take(ends, async () => {
            await questionPace.wait(ends);
            if (!isNeeded()) return unanswered;
            if (timeoutMs !== undefined) timer = setTimeout(() => over.abort(), timeoutMs);
            return (await ask({ signal: AbortSignal.any(ends), underWay: vm.underWay })) ?? unanswered;
          }).catch((err: unknown) => {
            if (ends.some(({ aborted }) => aborted)) return unanswered;
            throw err;
          });
        } finally {
          clearTimeout(timer);
          withSameKey?.delete(over);
          if (key !== undefined && withSameKey?.size === 0) questionsByKey.delete(key);
        }
      };
    });
  };

  const uiObj = ctx.newObject();
  try {
    vm.attachFn(uiObj, 'notify', (msgH, lvlH) => {
      const rawLvl = lvlH ? vm.dumpVm(lvlH) : undefined;
      options.host?.ui?.notify?.(
        shownPluginText(textOf(msgH, 'The message')),
        rawLvl === undefined || rawLvl === null ? undefined : String(rawLvl),
      );
    });
    vm.attachFn(uiObj, 'setStatus', (keyH, textH) => {
      options.host?.ui?.setStatus?.(keyOf(keyH, 'The name of a line'), shownPluginText(textOf(textH, 'The line')));
    });
    vm.attachFn(uiObj, 'setWidget', (idH, contentH) => {
      options.host?.ui?.setWidget?.(keyOf(idH, 'The name of a widget'), shownPluginText(textOf(contentH, 'The widget')));
    });
    const promptOf = (promptH: QuickJSHandle | undefined): string => textOf(promptH, 'The question');
    bridgeQuestion('select', undefined, (promptH, choicesH, optionsH) => {
      const prompt = promptOf(promptH);
      const given = choicesH ? vm.takeSent(choicesH, 'The list of choices') : undefined;
      const choices = Array.isArray(given) ? given.map(textOfValue) : [];
      return { prompt, choices, optionsH, ask: (call) => options.host?.ui?.select?.(prompt, choices, call) };
    });
    bridgeQuestion('confirm', false, (promptH, optionsH) => {
      const prompt = promptOf(promptH);
      return { prompt, optionsH, ask: (call) => options.host?.ui?.confirm?.(prompt, call) };
    });
    bridgeQuestion('input', undefined, (promptH, optionsH) => {
      const prompt = promptOf(promptH);
      return { prompt, optionsH, ask: (call) => options.host?.ui?.input?.(prompt, call) };
    });
    vm.attachFn(uiObj, 'withdraw', (keyH) => {
      for (const over of [...(questionsByKey.get(textOf(keyH, 'The key of a question')) ?? [])]) over.abort();
    });
    ctx.setProp(apiObj, 'ui', uiObj);
  } finally {
    uiObj.dispose();
  }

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
  ): string => {
    takeRoom(weightOf(relPath), 'The path');
    return assertPluginAllowedPath(
      options.pluginId,
      relPath,
      options.allowedPaths,
      options.trustTier,
      capability,
      resolveAllowedWorkspaceRoot(),
    );
  };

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
  const ownValues = new ValuesInMemory();
  const {
    hostStorageGet = ownValues.hostStorageGet,
    hostStorageSet = ownValues.hostStorageSet,
    hostStorageDelete = ownValues.hostStorageDelete,
    hostStorageList = ownValues.hostStorageList,
  } = options.host ?? {};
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
    bridgeAsyncHost(storageObj, 'get', 'file', (keyH) => {
      const key = validateStorageKey(keyH, 'get');
      return async () => {
        const value = await readIntoRoom(vm.underWay, `The value for "${key}"`, (takeRoom) => hostStorageGet(options.pluginId, key, takeRoom));
        if (value === undefined) return undefined;
        return toScriptValue(parseJsonExactly(typeof value === 'string' ? value : new TextDecoder().decode(value)));
      };
    });

    bridgeAsyncHost(storageObj, 'set', 'file', (keyH, valH) => {
      const key = validateStorageKey(keyH, 'set');
      const dumped = valH ? vm.takeWhole(valH, `The value for "${key}"`) : undefined;
      if (dumped === undefined) {
        throw new Error('api.storage.set value cannot be undefined (use delete() to remove a key)');
      }
      let json: string | undefined;
      try {
        json = JSON.stringify(dumped);
      } catch (err) {
        throw new Error(`api.storage.set value must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (json === undefined) throw new Error('api.storage.set value must be JSON-serializable');
      const value = json.length < LARGE_VALUE_CHARS ? json : bytesOfText(json);
      takeRoom(typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength, `The value for "${key}"`);
      return async () => {
        await hostStorageSet(options.pluginId, key, value);
      };
    });

    bridgeAsyncHost(storageObj, 'delete', 'file', (keyH) => {
      const key = validateStorageKey(keyH, 'delete');
      return async () => hostStorageDelete(options.pluginId, key);
    });

    bridgeAsyncHost(storageObj, 'list', 'file', (prefixH) => {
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
      return async () => readIntoRoom(vm.underWay, 'The list of its keys', (takeRoom) => hostStorageList(options.pluginId, prefix, takeRoom));
    });

    ctx.setProp(apiObj, 'storage', storageObj);
  } finally {
    storageObj.dispose();
  }

  const fsObj = ctx.newObject();
  try {
    bridgeAsyncHost(fsObj, 'readText', 'file', (relPathH) => {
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
      return async () => handler(options.pluginId, relPath, callOfPlugin('file'));
    });

    bridgeAsyncHost(fsObj, 'writeText', 'file', (relPathH, contentH) => {
      assertHostCap('filesystem.write', 'trusted');
      const rawPath = relPathH ? vm.dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.writeText requires a non-empty relative path string');
      }
      if (!contentH || ctx.typeof(contentH) !== 'string') {
        throw new Error('api.fs.writeText requires a string content argument');
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.write');
      const handler = options.host?.hostFsWrite;
      if (!handler) {
        throw new Error('Host filesystem write bridge is not configured');
      }
      const content = takeText(contentH, `The text for "${relPath}"`);
      return async () => {
        await handler(options.pluginId, relPath, content, callOfPlugin('file'));
      };
    });

    bridgeAsyncHost(fsObj, 'listDir', 'file', (relPathH) => {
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

    bridgeAsyncHost(fsObj, 'exists', 'file', (relPathH) => {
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

  const headersLeftOut = new Set<string>();
  /** In the log of the plugin, once for each header. */
  const sayLeftOut = (what: string, why: string): void => {
    if (headersLeftOut.has(what)) return;
    headersLeftOut.add(what);
    options.host?.log?.('warn', `A request goes out without ${what}. ${why}. The same is done each time, and only said once.`);
  };
  const sayHeaderLeftOut = (name: string, why: string): void => sayLeftOut(`its header ${JSON.stringify(name)}`, why);

  bridgeAsyncHost(apiObj, 'fetch', 'request', (urlH, initH) => {
    assertHostCap('network.outbound', 'trusted');
    const rawUrl = urlH ? vm.dumpVm(urlH) : undefined;
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || /[\r\n\0]/.test(rawUrl)) {
      throw new Error('api.fetch requires a non-empty URL string');
    }
    const url = rawUrl.trim();
    const safeUrl = assertSafePublicHttpUrl(url).toString();
    checkAllowedDomain(url);
    checkAllowedDomain(safeUrl);
    takeRoom(weightOf(safeUrl), 'The address');
    let fetchInit: PluginHostFetchInit | undefined;
    if (vm.isNonNullObject(initH)) {
      const inInit = <T>(name: string, take: (valueH: QuickJSHandle) => T): T => {
        const valueH = ctx.getProp(initH, name);
        try {
          return take(valueH);
        } finally {
          valueH.dispose();
        }
      };
      const givenHeaders = inInit('headers', vm.takeVm);
      const rawMethod = inInit('method', vm.takeVm);
      let safeHeaders: Record<string, string> | undefined;
      const headers = byName(givenHeaders);
      if (!headers) sayLeftOut('its headers', 'They must be an object with the names and the values, or a list of pairs of them');
      if (headers && givenHeaders) {
        safeHeaders = {};
        for (const [k, v] of headers) {
          // One that is there without a value isn't meant to be sent
          if (v === undefined || v === null) continue;
          const name = k.trim();
          const value = typeof v === 'object' && !isLongNumber(v) ? undefined : textOfValue(v).trim();
          if (FORBIDDEN_PLUGIN_FETCH_HEADERS.has(name.toLowerCase())) sayHeaderLeftOut(name, 'A plugin can\'t set this one');
          else if (!name || /[\r\n\0]/.test(name)) sayHeaderLeftOut(name, 'That is no name for a header');
          else if (value === undefined || /[\r\n\0]/.test(value)) sayHeaderLeftOut(name, 'Its value isn\'t one line of text');
          else safeHeaders[name] = value;
        }
        takeRoom(weightOf(safeHeaders), `What is asked of ${new URL(safeUrl).host}`);
      }
      let method: string | undefined;
      if (rawMethod !== undefined) {
        if (typeof rawMethod !== 'string' || /[\r\n\0]/.test(rawMethod)) {
          throw new Error('Unsupported api.fetch HTTP method.');
        }
        const normalizedMethod = rawMethod.trim().toUpperCase();
        if (!normalizedMethod || !ALLOWED_PLUGIN_FETCH_METHODS.has(normalizedMethod)) {
          throw new Error(`Unsupported api.fetch HTTP method "${normalizedMethod}".`);
        }
        method = normalizedMethod;
      }
      const body = inInit('body', (bodyH) => {
        const type = ctx.typeof(bodyH);
        if (type === 'string') return takeText(bodyH, `The text for ${new URL(safeUrl).host}`);
        if (type === 'undefined' || (type === 'object' && !vm.isNonNullObject(bodyH))) return undefined;
        throw new Error('api.fetch can only send text as the body of a request.');
      });
      fetchInit = {
        ...(method !== undefined ? { method } : {}),
        ...(safeHeaders !== undefined ? { headers: safeHeaders } : {}),
        ...(body !== undefined ? { body } : {}),
        ...timeLimit(inInit('timeoutMs', vm.dumpVm)),
      };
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
    return async () => handler(options.pluginId, safeUrl, fetchInit, callOfPlugin('request'));
  });

  bridgeAsyncHost(apiObj, 'exec', 'program', (commandH, argsH, optsH) => {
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
      takeRoom(weightOf(execArgs), 'What the program is called with');
    }
    let execOpts: PluginHostExecOptions | undefined;
    if (vm.isNonNullObject(optsH)) {
      const dumpedOpts = vm.dumpVm(optsH);
      if (dumpedOpts && typeof dumpedOpts === 'object' && !Array.isArray(dumpedOpts)) {
        const rec = dumpedOpts as Record<string, unknown>;
        const cwd = typeof rec['cwd'] === 'string' && rec['cwd'].trim() && !rec['cwd'].includes('\0')
          ? rec['cwd'].trim()
          : undefined;
        const readOnlyCwd = rec['readOnlyCwd'] === true ? true : undefined;
        const isolateNetwork = rec['isolateNetwork'] === true ? true : undefined;
        const requireOsContainment = rec['requireOsContainment'] === true ? true : undefined;
        execOpts = {
          ...(cwd !== undefined ? { cwd } : {}),
          ...timeLimit(rec['timeoutMs']),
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
    return async () => handler(options.pluginId, command, execArgs, execOpts, callOfPlugin('program'));
  });
}
