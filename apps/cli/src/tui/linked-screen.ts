/** Other computers with GoodVibes that chats can move to, as pages of the terminal app: linking one, the tokens both sides need, and ending a link. */
import {
  aboutOwnToken,
  endLink,
  isUnencryptedAddress,
  LINK_LEVELS,
  LINK_WORDS as WORDS,
  linkComputer,
  LINKED_COMPUTERS_MODULE,
  linkLevelName,
  NO_LINK,
  readLinkedComputers,
  storeTokenOfLink,
  whyNotDone,
  whyNotLoaded,
  type LinkedComputer,
  type TypedLink,
} from '@goodvibes/client-runtime';
import { typedSecret } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, copyText } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'links' | 'new' | 'level' | 'token' }
  | { readonly at: 'link' | 'end'; readonly link: LinkedComputer };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const atMost = ({ modeCeiling }: LinkedComputer): string => `at most ${linkLevelName(modeCeiling)}`;

/** The page of a link that was ended meanwhile, also in another window. */
const ended = (title: string): View => ({ title, lines: [{ text: WORDS.ended, isWarning: true }], rows: [] });

class LinkedScreen extends PagesScreen<Page> {
  readonly name = 'Linked Computers';
  private links: readonly LinkedComputer[] | undefined;
  private problem: string | undefined;
  private typed: TypedLink = NO_LINK;
  /** The one that is to be entered on the other computer; the service doesn't show it again. */
  private made: { readonly id: string; readonly label: string; readonly text: string } | undefined;
  /** Counts the readings; the newest is shown. */
  private turn = 0;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'links' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'linkedComputers') void this.load();
  }

  protected override isFilledIn({ at }: Page): boolean {
    return at === 'new' && `${this.typed.label}${this.typed.url}${this.typed.token}`.trim() !== '';
  }

  protected override drop({ at }: Page): void {
    if (at === 'new') this.typed = NO_LINK;
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const links = await withModule(this.tui, LINKED_COMPUTERS_MODULE, () => readLinkedComputers(this.call));
      put(() => {
        this.links = links;
        this.problem = undefined;
      });
    } catch (err) {
      put(() => { this.problem = whyNotLoaded(err); });
    }
  }

  private change(doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      try {
        return await withModule(this.tui, LINKED_COMPUTERS_MODULE, act);
      } finally {
        void this.load();
      }
    });
  }

  private toLinks(): void {
    const pages = this.screen.path.length - 1;
    if (!this.isOver() && pages > 0) this.back(pages);
  }

  private isEnded(linkId: string): boolean {
    return this.links !== undefined && !this.links.some(({ id }) => id === linkId);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'links': return this.linksView();
      case 'new': return this.newView();
      case 'level': return this.levelView();
      case 'token': return this.tokenView();
      case 'link': return this.linkView(page.link);
      case 'end': return this.isEnded(page.link.id) ? ended(page.link.label) : askFirst({
        title: `End the link to ${page.link.label}?`,
        about: WORDS.aboutEnding,
        label: 'End it',
        back: () => this.back(),
        act: () => {
          const back = this.backFromHere(2);
          this.change('Ending it', async () => {
            const { said } = await endLink(this.call, page.link);
            back();
            return said;
          });
        },
      });
    }
  }

  private linksView(): View {
    const { links, problem } = this;
    return {
      title: '',
      lines: [
        { text: WORDS.about },
        ...(problem === undefined ? [] : [{ text: whyNotDone('The links to other computers could not be loaded', problem), isWarning: true }]),
        ...(links ? (links.length === 0 ? [{ text: 'None is linked yet.' }] : []) : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
        ...(links ?? []).map((link): Row => ({ id: `link:${link.id}`, label: link.label, detail: link.url, right: atMost(link), run: () => this.open({ at: 'link', link }) })),
        { id: 'new', label: 'Link a computer…', run: () => this.open({ at: 'new' }) },
      ],
    };
  }

  private linkView(link: LinkedComputer): View {
    if (this.isEnded(link.id)) return ended(link.label);
    return {
      title: link.label,
      lines: [{ text: link.url }, { text: `${WORDS.level} ${linkLevelName(link.modeCeiling)}.` }],
      rows: [
        {
          id: 'token',
          label: 'Enter its token…',
          run: () => this.edit({
            label: `Token that ${link.label} made for this computer`,
            before: '',
            enter: 'store it',
            isHidden: true,
            save: (_, text) => {
              if (!text.trim()) return;
              this.screen.editor = undefined;
              this.change('Storing it', () => storeTokenOfLink(this.call, link, text));
            },
          }),
        },
        { id: 'end', label: 'End the link', isDanger: true, run: () => this.open({ at: 'end', link }) },
      ],
    };
  }

  private put(part: Partial<TypedLink>): void {
    this.typed = { ...this.typed, ...part };
  }

  private newView(): View {
    const { label, url, token, level, isPlain } = this.typed;
    return {
      title: 'Link a computer',
      lines: [{ text: WORDS.about }, ...(isUnencryptedAddress(url) ? [{ text: WORDS.plain, isWarning: true }] : [])],
      rows: [
        this.field({ id: 'label', label: 'Name', value: label }, (text) => this.put({ label: text })),
        this.field({ id: 'url', label: 'Address', value: url, help: `For example ${WORDS.example}` }, (text) => this.put({ url: text })),
        ...(isUnencryptedAddress(url) ? [{
          id: 'plain',
          label: 'Send without encryption',
          right: isPlain ? 'yes' : 'no',
          run: () => {
            this.put({ isPlain: !isPlain });
            this.renderNow();
          },
        }] : []),
        { id: 'level', label: WORDS.level, right: linkLevelName(level), run: () => this.open({ at: 'level' }, LINK_LEVELS.indexOf(level)) },
        this.field({ id: 'token', label: WORDS.token, value: token, help: WORDS.aboutToken, whenEmpty: 'you can enter it later', isSecret: true }, (text) => this.put({ token: typedSecret(text) })),
        { id: 'link', label: 'Link it', decides: true, run: () => this.link() },
      ],
    };
  }

  private levelView(): View {
    return {
      title: WORDS.level,
      lines: [],
      rows: LINK_LEVELS.map((level): Row => ({
        id: level,
        label: linkLevelName(level),
        right: level === this.typed.level ? '✓' : undefined,
        run: () => {
          this.put({ level });
          this.back();
        },
      })),
    };
  }

  private link(): void {
    const { typed } = this;
    if (!typed.label.trim() || !typed.url.trim()) {
      this.say(failedNotice('Fill in the name and the address first.'));
      return;
    }
    if (isUnencryptedAddress(typed.url) && !typed.isPlain) {
      this.say(failedNotice('This address is not encrypted. Use one with https://, or choose "Send without encryption".'));
      return;
    }
    this.change('Linking it', async () => {
      const { link, token, said } = await linkComputer(this.call, typed);
      this.keepingRows(() => {
        this.links = this.links && [link, ...this.links.filter(({ id }) => id !== link.id)];
        this.made = { id: link.id, label: link.label, text: token };
      });
      if (this.typed === typed) this.typed = NO_LINK;
      this.toLinks();
      if (!this.isOver()) this.open({ at: 'token' });
      return said;
    });
  }

  private tokenView(): View {
    const { made } = this;
    if (!made) return { title: 'Token', lines: [], rows: [] };
    const title = `Token for ${made.label}`;
    if (this.isEnded(made.id)) return ended(title);
    return {
      title,
      lines: [{ text: aboutOwnToken(made.label) }],
      written: made,
      rows: [{ id: 'copy', label: 'Copy it', run: () => copyText(this.tui, made.text, 'the token', (notice) => this.say(notice)) }],
    };
  }
}

export function openLinkedScreen(tui: TuiSessionState, actions: Actions): void {
  new LinkedScreen(tui, actions).begin();
}
