/** Whether the assistant, or an agent, could answer on this machine: with the outside program of its chat, or the provider of its model. */
import { ADDRESS_FIELD, noKeyYet, noProviderFor, type DriverId, type ProgramRef } from '@goodvibes/contracts';
import { accountEnv, discoverHostedHarnesses, inferProviderFamily, resolveHarnessBinary } from '@goodvibes/driver-core';
import { parseProviderModel, SIGN_IN_PROVIDERS, type NativeAgentDriver } from '@goodvibes/driver-native';
import type { DaemonContext } from './daemon-context.ts';

export class AssistantAbility {
  /** Which providers a model has that several of them offer takes the list of all models to say. */
  private pool: { readonly model: string; readonly among: string; readonly isHere: boolean } | undefined;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'execution' | 'modelChoices' | 'nativeDriver' | 'pluginHost' | 'programAccounts'>,
  ) {}

  /** It is asked every few seconds, so nothing is started and nothing is sent for it. */
  async canAnswerIn(sessionId: string): Promise<boolean> {
    const { sink, modelChoices } = this.daemon;
    const session = sink.getSession(sessionId);
    return session !== undefined && this.canUse(modelChoices.programOf(session), session.model);
  }

  /** `model` undefined: whichever new chats with this program have. */
  async canUse(program: ProgramRef, model: string | undefined): Promise<boolean> {
    const { sink, nativeDriver } = this.daemon;
    if (program.driverId !== 'native') return this.isProgramHere(program);
    const provider = inferProviderFamily(model);
    const given = provider && sink.getSetting<Readonly<Record<string, DriverId>>>('drivers.providers', {})[provider];
    // The models of a provider that is given to a program run in that one.
    if (given && given !== 'native') return this.isProgramHere({ driverId: given });
    return nativeDriver !== undefined && this.isProviderHere(nativeDriver, model);
  }

  /** Why GoodVibes' own agent can't answer with this model: nothing was entered here for its provider. Undefined when it can, and when only a message shows it. */
  async whyNot(model: string): Promise<string | undefined> {
    const { sink, nativeDriver } = this.daemon;
    if (!nativeDriver || model.toLowerCase() === 'auto' || await this.canUse({ driverId: 'native' }, model)) return undefined;
    const given = sink.getSetting<Readonly<Record<string, DriverId>>>('drivers.providers', {})[inferProviderFamily(model) ?? ''];
    if (given && given !== 'native') return undefined;
    const noPool = nativeDriver.modelCatalog.whyNoPool(model);
    if (noPool !== undefined) return noPool;
    const wanted = this.providerOf(nativeDriver, model);
    const provider = nativeDriver.listProviders().find(({ id }) => id.toLowerCase() === wanted);
    if (!provider || model.toLowerCase().startsWith('multi/')) return noProviderFor(model);
    // A model server on this computer may only not run now. With something entered, its own error says what is wrong.
    if (provider.localOnly || provider.isConnection || provider.hold || provider.access) return undefined;
    return noKeyYet(provider.displayName, model, SIGN_IN_PROVIDERS.has(provider.id));
  }

  private isProgramHere(program: ProgramRef): boolean {
    const { execution, programAccounts } = this.daemon;
    const set = programAccounts.startNow(program);
    // This one runs on a server, wherever that is.
    if (program.driverId === 'opencode' && set?.fields[ADDRESS_FIELD] !== undefined) return true;
    const env = accountEnv(process.env, set?.variables ?? {});
    const named = set?.path ?? (program.acpAgentId === undefined ? undefined : execution?.acpRegistry.getAgent(program.acpAgentId)?.binary);
    if (named !== undefined) return resolveHarnessBinary(named, { env }) !== null;
    if (program.acpAgentId !== undefined) return false;
    return discoverHostedHarnesses(env).some(({ driverId, installed }) => driverId === program.driverId && installed);
  }

  /** `model` undefined: any that can be used. */
  private async isProviderHere(native: NativeAgentDriver, model: string | undefined): Promise<boolean> {
    const isKnown = this.isModelHere(native, model);
    if (isKnown !== undefined || model === undefined) return isKnown ?? false;
    const { pluginHost } = this.daemon;
    await pluginHost.whenLoaded(['register.provider']);
    return [...pluginHost.listProviders().map(({ name }) => name), ...pluginHost.listVirtualModels().map(({ id }) => id)]
      .some((name) => [this.providerOf(native, model), model.toLowerCase()].includes(name.toLowerCase()));
  }

  private providerOf(native: NativeAgentDriver, model: string): string {
    const { provider } = parseProviderModel(model, new Set(native.listProviders().map(({ id }) => id.toLowerCase())));
    return provider ?? inferProviderFamily(model) ?? 'openai';
  }

  /** Whether GoodVibes' own agent can use this model here. Undefined when only the plugins can say it. */
  isModelHere(native: NativeAgentDriver, model: string | undefined): boolean | undefined {
    const { modelCatalog } = native;
    const providers = native.listProviders();
    const usable = providers.filter(({ configured }) => configured).map(({ id }) => id.toLowerCase());
    if (model === undefined) return usable.length > 0 || modelCatalog.getSnapshot().models.some(({ available }) => available);
    if (model.toLowerCase().startsWith('multi/')) {
      const among = usable.join(' ');
      if (this.pool?.model !== model || this.pool.among !== among) {
        const of = (backend: string): string => backend.slice(0, backend.indexOf('/')).toLowerCase();
        this.pool = { model, among, isHere: modelCatalog.resolveSyntheticBackends(model).some((backend) => usable.includes(of(backend))) };
      }
      return this.pool.isHere;
    }
    const wanted = this.providerOf(native, model);
    if (usable.includes(wanted)) return true;
    // One that runs on this computer needs no key. It is here when it has answered with its models.
    if (modelCatalog.getSnapshot({ providerId: wanted }).models.some(({ available }) => available)) return true;
    return providers.some(({ id }) => id.toLowerCase() === wanted) ? false : undefined;
  }
}
