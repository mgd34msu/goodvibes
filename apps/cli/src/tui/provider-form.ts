/** What a provider needs beside its key, such as a project or a region, as a page of the terminal app opened from the providers. */
import { listNotices, storeKeys } from '@goodvibes/client-runtime';
import { changedAccess, enteredValue, providerKeyLine, providerSettingLine, savedAccess, typedSecret, type ProviderSetting } from '@goodvibes/contracts';
import { reconcileProviderSelection } from './modal-keys/loaders.ts';
import { filterProviderModalEntries, type ProviderModalEntry } from './modals.ts';
import { doneNotice, failedNotice, failure } from './modals/notice.ts';
import { PagesScreen, type View } from './pages.ts';
import type { ActiveWorkspaceModal, RpcModelCatalogResponse, TuiSessionActions, TuiSessionState } from './tui-state.ts';

type ProvidersScreen = Extract<ActiveWorkspaceModal, { kind: 'providers' }>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'loadProvidersForModal'>;

/** Whether the provider takes what was saved shows when it is asked for its models. */
export async function loadModelsOf(
  tui: TuiSessionState,
  actions: Actions,
  providers: ProvidersScreen,
  { id, displayName }: Pick<ProviderModalEntry, 'id' | 'displayName'>,
  saved: string,
  /** What else there is to know of it. */
  note?: string,
): Promise<void> {
  const { client, hostGen } = tui;
  const ticket = ++tui.modelCatalogLoadSeq;
  providers.loadTicket = ticket;
  providers.refreshing = true;
  providers.statusNotice = `${saved}. Loading the models…`;
  actions.renderNow();
  const problem = await client.call<RpcModelCatalogResponse>('models.refresh', { force: true, providerId: id }).then(
    (answer) => {
      const notice = listNotices(answer)[id.toLowerCase()];
      return notice && failedNotice([`${saved}.`, note, notice].filter(Boolean).join(' '));
    },
    (err: unknown) => [failure(err, `${saved}, but the models of ${displayName} could not be read`), note].filter(Boolean).join(' '),
  );
  if (tui.closed || tui.hostGen !== hostGen) return;
  const updated = await actions.loadProvidersForModal(providers);
  if (tui.closed || tui.hostGen !== hostGen || providers.loadTicket !== ticket) return;
  const selected = filterProviderModalEntries(providers.providers, providers.query, providers.filter)[providers.selectedIndex]?.id;
  providers.providers = updated;
  reconcileProviderSelection(providers, selected ?? id);
  providers.refreshing = false;
  providers.statusNotice = problem ?? doneNotice(note ? `${saved}. ${note}` : saved);
  actions.renderNow();
}

/** How it stands by what was saved for it, until the list of providers says it. A variable of the same name still counts before that. */
function withSaved(provider: ProviderModalEntry, keyName: string, saved: Readonly<Record<string, string | null>>): ProviderModalEntry {
  const { keyPlace, settings = [] } = provider;
  const isKeyUsed = Object.hasOwn(saved, keyName) && !(keyPlace?.isVariable && keyPlace.name === keyName);
  return {
    ...provider,
    ...(isKeyUsed ? { access: 'key' as const, keyPlace: { name: keyName, isVariable: false } } : {}),
    settings: settings.map((setting): ProviderSetting => {
      const value = saved[setting.key];
      if (value === undefined || (typeof setting.from === 'object' && setting.from.variable === setting.key)) return setting;
      return value === null
        ? { ...setting, value: '', from: undefined, problem: 'Taken out.' }
        : { ...setting, value, from: 'entered', problem: undefined };
    }),
  };
}

class ProviderForm extends PagesScreen<'form'> {
  readonly name = 'Providers';
  private typed: Readonly<Record<string, string>> = {};
  private isSaving = false;

  constructor(
    tui: TuiSessionState,
    private readonly actions: Actions,
    /** Where Esc leads back to. */
    private readonly from: ProvidersScreen,
    private provider: ProviderModalEntry,
    private readonly keyName: string,
  ) {
    super(tui, actions.renderNow, 'form');
  }

  protected leave(): void {
    if (this.isOver()) return;
    this.tui.activeWorkspaceModal = this.from;
    this.renderNow();
  }

  private changes(): Record<string, string | null> {
    return changedAccess(this.keyName, this.provider.settings ?? [], this.typed);
  }

  protected override isFilledIn(): boolean {
    return Object.keys(this.changes()).length > 0;
  }

  private note(key: string, text: string): void {
    this.typed = { ...this.typed, [key]: text };
  }

  private settingRow(setting: ProviderSetting): View<unknown>['rows'][number] {
    const { key, label, help } = setting;
    const entered = enteredValue(setting);
    return this.field({
      id: key,
      label,
      value: this.typed[key] ?? entered,
      help: [help, providerSettingLine(setting)].filter(Boolean).join(' '),
      whenEmpty: entered ? 'taken out when you save' : providerSettingLine(setting),
    }, (text) => this.note(key, text));
  }

  protected view(): View<unknown> {
    const { keyName, typed, provider } = this;
    const { displayName, settings = [] } = provider;
    const keyLine = providerKeyLine(provider, keyName);
    return {
      title: displayName,
      lines: [],
      rows: [
        this.field(
          { id: keyName, label: 'Key', value: typed[keyName] ?? '', help: keyLine, whenEmpty: keyLine, isSecret: true },
          (text) => this.note(keyName, typedSecret(text)),
        ),
        ...settings.map((setting) => this.settingRow(setting)),
        { id: 'save', label: 'Save', decides: true, run: () => this.save() },
      ],
    };
  }

  private save(): void {
    const { tui, actions, from, provider, keyName, typed } = this;
    const changes = this.changes();
    if (Object.keys(changes).length === 0) {
      this.say(failedNotice('Change something first.'));
      return;
    }
    if (this.isSaving) return;
    this.isSaving = true;
    this.say('Saving…');
    this.attempt(async () => {
      let note: string | undefined;
      try {
        note = await storeKeys(this.call, changes);
      } finally {
        this.isSaving = false;
      }
      const saved = savedAccess(provider.displayName, keyName, changes);
      // What is saved is nothing filled in any more, whether the list can be read or not. The rest was typed since.
      this.provider = withSaved(this.provider, keyName, changes);
      this.typed = Object.fromEntries(Object.entries(this.typed).filter(([key, text]) => text !== typed[key]));
      const goesOn = this.screen.editor !== undefined || Object.keys(this.typed).length > 0;
      if (goesOn) this.say(doneNotice(note ? `${saved}. ${note}` : saved));
      else this.leave();
      const showSaved = async (): Promise<void> => {
        if (goesOn && await this.readAgain()) this.renderNow();
      };
      // The models can take long.
      await showSaved();
      if (tui.hostGen !== this.hostGen) return;
      await loadModelsOf(tui, actions, from, provider, saved, note);
      await showSaved();
    });
  }

  /** How the provider stands by now; `false` when that can't be read. */
  private async readAgain(): Promise<boolean> {
    const { tui, hostGen, from, provider } = this;
    if (tui.hostGen !== hostGen) return false;
    const listed = (await this.actions.loadProvidersForModal(from)).find(({ id }) => id === provider.id);
    if (!listed || from.problem !== undefined || tui.hostGen !== hostGen) return false;
    this.provider = listed;
    return true;
  }
}

/** False when a key is all it needs. */
export function openProviderForm(tui: TuiSessionState, actions: Actions, from: ProvidersScreen, provider: ProviderModalEntry): boolean {
  if (!provider.settings || !provider.apiKeyEnv) return false;
  new ProviderForm(tui, actions, from, provider, provider.apiKeyEnv).show();
  return true;
}
