/** The keys and passwords GoodVibes keeps, as pages of the terminal app: their names, a new one, another value for one, and deleting one. */
import {
  companyOf,
  deleteNamedKey,
  SAVED_KEYS_WORDS as WORDS,
  storeNamedKey,
  whyNotDone,
  whyNotLoaded,
} from '@goodvibes/client-runtime';
import { keyInEnvironmentNote, typedSecret, type ListedKeys } from '@goodvibes/contracts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, headed } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' }
  /** `name`: the one that is stored under it gets another value. */
  | { readonly at: 'store'; readonly name?: string | undefined }
  | { readonly at: 'key' | 'delete'; readonly name: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Typed {
  readonly name: string;
  readonly value: string;
  /** What belongs to the key, by the name it is stored under. */
  readonly beside: Readonly<Record<string, string>>;
}
const NOTHING_TYPED: Typed = { name: '', value: '', beside: {} };

class KeysScreen extends PagesScreen<Page> {
  readonly name = WORDS.title;
  private names: readonly string[] | undefined;
  private inEnvironment: readonly string[] = [];
  private problem: string | undefined;
  private typed = NOTHING_TYPED;
  /** Counts the readings; the newest is shown. */
  private turn = 0;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'savedKeys') void this.load();
  }

  protected override isFilledIn({ at }: Page): boolean {
    const { name, value, beside } = this.typed;
    return at === 'store' && [name, value, ...Object.values(beside)].some(Boolean);
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const { secrets, inEnvironment = [] } = await this.call('secrets.list', {}) as ListedKeys;
      put(() => {
        this.names = secrets.map(({ key }) => key);
        this.inEnvironment = inEnvironment;
        this.problem = undefined;
      });
    } catch (err) {
      put(() => { this.problem = whyNotLoaded(err); });
    }
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'store': return this.storeView(page.name);
      case 'key': return this.keyView(page.name);
      case 'delete': return askFirst({
        title: `Delete ${page.name}?`,
        about: WORDS.deleteAbout,
        label: 'Delete it',
        back: () => this.back(),
        act: () => this.remove(page.name),
      });
    }
  }

  private listView(): View {
    const { names, problem } = this;
    const { search } = this.screen;
    const query = search.trim().toLowerCase();
    const found = (names ?? []).filter((name) => name.toLowerCase().includes(query));
    return {
      title: '',
      lines: problem
        ? [{ text: whyNotDone('The names of the stored keys could not be loaded', problem), isWarning: true }]
        : names
          ? names.length === 0 ? [{ text: WORDS.isEmpty }] : query && found.length === 0 ? [{ text: 'No stored key has this in its name.' }] : []
          : [{ text: 'Loading…' }],
      search: names && names.length > 0 ? search : undefined,
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...(query ? [] : [{ id: 'store', label: 'Store a key or password', run: () => this.openStore() }]),
        ...headed(`Stored (${names?.length ?? 0})`, found.map((name): Row => ({
          id: `key:${name}`,
          label: name,
          detail: this.inEnvironment.includes(name) ? 'the environment has one too' : undefined,
          run: () => this.open({ at: 'key', name }),
        }))),
      ],
    };
  }

  /** Why the one under this name is not used. */
  private readonly noteOn = (name: string): View['lines'] => (this.inEnvironment.includes(name) ? [{ text: keyInEnvironmentNote(name) }] : []);

  private keyView(name: string): View {
    // It can have been deleted elsewhere meanwhile
    if (this.names?.includes(name) === false) {
      return { title: name, lines: [{ text: `Nothing is stored under ${name}.` }], rows: [{ id: 'back', label: 'Go back', run: () => this.back() }] };
    }
    return {
      title: name,
      lines: this.noteOn(name),
      rows: [
        { id: 'replace', label: 'Enter another one in its place', run: () => this.openStore(name) },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', name }) },
      ],
    };
  }

  private openStore(name?: string): void {
    this.typed = NOTHING_TYPED;
    this.open({ at: 'store', name });
  }

  private storeView(given: string | undefined): View {
    const { typed } = this;
    const name = (given ?? typed.name).trim();
    const type = (change: Partial<Typed>): void => { this.typed = { ...this.typed, ...change }; };
    return {
      title: given ?? 'Store a key or password',
      lines: [{ text: WORDS.about }, ...this.noteOn(name)],
      rows: [
        ...(given === undefined
          ? [this.field({ id: 'name', label: 'Name', value: typed.name, help: `${WORDS.nameHelp}.`, whenEmpty: 'missing' }, (text) => type({ name: text }))]
          : []),
        this.field(
          { id: 'value', label: WORDS.valueLabel, value: typed.value, whenEmpty: 'missing', isSecret: true },
          (text) => type({ value: typedSecret(text) }),
        ),
        ...companyOf(name).map(({ key, label, help, isSecret }) => this.field(
          { id: key, label, value: typed.beside[key] ?? '', help, whenEmpty: this.names?.includes(key) ? 'stored' : 'empty', isSecret },
          (text) => type({ beside: { ...this.typed.beside, [key]: text } }),
        )),
        { id: 'save', label: 'Store it', decides: true, run: () => this.store(name) },
      ],
    };
  }

  private store(name: string): void {
    const { typed } = this;
    if (!name || !typed.value.trim()) {
      this.say(failedNotice(name ? 'Enter the key or password first.' : 'Enter the name first.'));
      return;
    }
    this.work('Storing', async () => {
      const said = await storeNamedKey(this.call, name, typed.value, typed.beside);
      if (this.typed === typed) this.typed = NOTHING_TYPED;
      await this.load();
      if (!this.isOver() && this.page.at === 'store' && !this.isFilledIn(this.page) && !this.screen.editor) this.back();
      return said;
    });
  }

  private remove(name: string): void {
    this.work('Deleting', async () => {
      const said = await deleteNamedKey(this.call, name);
      await this.load();
      // The pages of the one that is gone
      if (!this.isOver() && this.page.at === 'delete' && this.page.name === name) this.back(2);
      return said;
    });
  }
}

export function openKeysScreen(tui: TuiSessionState, actions: Actions): void {
  new KeysScreen(tui, actions).begin();
}
