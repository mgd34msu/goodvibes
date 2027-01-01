/**
 * The user looks at the page an agent has open in its browser, and uses it. Without zod, so that the first load of the web
 * app stays small; the module checks what comes in. The calls:
 *
 * - `browser.view.chats`: `{}` → `{ chats: BrowsedChat[] }`
 * - `browser.view.next`: BrowserLook → BrowserSight. It waits for something new, and answers without anything after some seconds.
 * - `browser.view.leave`: `{ viewId, isGone? }`. A window that is closed, or, with `isGone`, may only be loading again.
 * - `browser.view.takeOver`: `{ viewId, chat? }` → BrowserControl. From then on this window may use the pages of the chat,
 *   and the agent's next step waits.
 * - `browser.view.handBack`: `{ chat? }` → BrowserHandedBack. The agent goes on, whichever window took over.
 * - `browser.view.act`: BrowserActs → BrowserActed
 * - `browser.view.addFile`: BrowserFilePiece → `{ received, isWhole }`. A piece of a file the page asked for.
 * - `browser.view.download`: DownloadAsked → DownloadPiece. A piece of a file that a page has downloaded.
 * - `browser.view.dropDownload`: `{ viewId, chat?, id }` → `{ dropped }`. Deletes a downloaded file, or ends the download.
 */

/** The longest `browser.view.next` waits. */
export const LOOK_WAIT_MS = 8_000;
/** So many of the pictures it got last a window keeps, so that one that comes back, as with a blinking cursor, isn't sent again. */
export const KEPT_PICTURES = 4;

/** A chat whose agent has pages open in the browser. */
export interface BrowsedChat {
  readonly sessionId: string;
  readonly pages: number;
  /** Of the page the agent is at. */
  readonly title: string;
  /** Since when the user has the browser. */
  readonly takenOverAt?: number | undefined;
  /** The agent can't go on without the user: what it asked them to do there, and when. */
  readonly asks?: string | undefined;
  readonly askedAt?: number | undefined;
  /** For a chat on another of the user's machines, which the apps don't know: the one it works for, and what it is called. */
  readonly under?: string | undefined;
  readonly agent?: string | undefined;
  /** The pages are on another of the user's machines, which can't be reached now. */
  readonly away?: BrowserAway | undefined;
}

export interface BrowserAway {
  /** What that machine is called. */
  readonly machine: string;
  /** GoodVibes has ended there, and its pages were closed with it. Without this nobody knows whether they are still open. */
  readonly isClosed?: boolean | undefined;
  /** The user has handed the browser back meanwhile. The agent gets it as soon as that machine can be reached again. */
  readonly isHandedBack?: boolean | undefined;
}

export interface BrowserHandedBack {
  readonly handedBack: boolean;
  /** When it isn't handed back yet: why, and when it will be. */
  readonly note?: string | undefined;
}

export interface BrowserTab {
  readonly pageId: string;
  readonly title: string;
  readonly url: string;
  /** The one the agent is at. */
  readonly isAgents?: boolean | undefined;
}

/** The keys that are held, as in a DOM event. */
export interface HeldKeys {
  readonly alt?: boolean | undefined;
  readonly ctrl?: boolean | undefined;
  readonly meta?: boolean | undefined;
  readonly shift?: boolean | undefined;
}

export interface PageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the keyboard of a phone has to be for a field. `code` and `pin` take a code that is sent to the user, a `pin` of digits only. */
export type FieldKind = 'text' | 'email' | 'number' | 'decimal' | 'tel' | 'url' | 'search' | 'password' | 'code' | 'pin' | 'lines';

export interface TextPlace extends PageRect {
  readonly kind: FieldKind;
}

export interface FocusedField extends TextPlace {
  /** What the page suggests for it. */
  readonly suggestions?: readonly string[] | undefined;
}

export interface ListChoice {
  /** Its place in the list of the page, which `choose` names. */
  readonly at: number;
  readonly label: string;
  readonly isOff?: boolean | undefined;
  /** The heading it stands below. */
  readonly group?: string | undefined;
}

/** A list, a date or a color, whose choices the browser would show in a window of its own. The app shows them instead. */
export type PageChoice = PageRect & (
  | { readonly kind: 'list'; readonly choices: readonly ListChoice[]; readonly chosen: number }
  | {
    readonly kind: 'date' | 'time' | 'datetime-local' | 'month' | 'week' | 'color';
    readonly value: string;
    readonly min?: string | undefined;
    readonly max?: string | undefined;
    readonly step?: string | undefined;
  }
);

/** The page asks for files. */
export interface FilesAsked {
  readonly isSeveral: boolean;
  /** As in the page's field, such as `image/*`. */
  readonly accept?: string | undefined;
}

/** A message or a question of the page that everything on it waits for. */
export interface BoxShown {
  readonly type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  readonly message: string;
  readonly defaultText?: string | undefined;
}

/** A file that a page of the chat has downloaded. GoodVibes keeps it with the chat. */
export interface BrowserDownload {
  readonly id: string;
  readonly name: string;
  /** How much of it is here. */
  readonly sizeBytes: number;
  /** The rest of it is still to come. */
  readonly isArriving?: boolean | undefined;
  /** How large it will be, when the site has said so. */
  readonly ofBytes?: number | undefined;
  /** Why it isn't here. */
  readonly problem?: string | undefined;
}

/** What `browser.view.download` takes. */
export interface DownloadAsked {
  readonly viewId: string;
  readonly chat?: string | undefined;
  readonly id: string;
  readonly offset: number;
}

export interface DownloadPiece {
  readonly dataBase64: string;
  /** Where the next piece begins; missing after the last one. */
  readonly nextOffset?: number | undefined;
}

/** Who uses the browser. */
export interface BrowserControl {
  /** `here`: this window. `elsewhere`: the user, but in another window or on another device. */
  readonly who: 'agent' | 'here' | 'elsewhere';
  readonly since?: number | undefined;
  /** The agent's next step waits for the user to be done. */
  readonly isAgentWaiting?: boolean | undefined;
}

export interface BrowserState {
  /** Changes with each new state. */
  readonly version: number;
  readonly tabs: readonly BrowserTab[];
  /** The tab that is shown. Missing when the chat has none any more. */
  readonly pageId?: string | undefined;
  /** The page was read without a browser, so there is nothing to see. */
  readonly isWithoutPicture?: boolean | undefined;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly isLoading: boolean;
  readonly control: BrowserControl;
  /** What the agent asked the user to do. */
  readonly asks?: string | undefined;
  /** What there is to say of the page, such as why a part of it stays empty. */
  readonly notes?: readonly string[] | undefined;
  /** The newest first. */
  readonly downloads?: readonly BrowserDownload[] | undefined;
  readonly box?: BoxShown | undefined;
  readonly choice?: PageChoice | undefined;
  readonly files?: FilesAsked | undefined;
  /** The field that is written in. */
  readonly field?: FocusedField | undefined;
  /** Where text can be written, for a device whose keyboard has to open with the tap itself. */
  readonly textPlaces?: readonly TextPlace[] | undefined;
}

/** What a window asks for with `browser.view.next`. */
export interface BrowserLook {
  /** The window, named by itself. */
  readonly viewId: string;
  /** Missing for the pages that no chat has opened. */
  readonly chat?: string | undefined;
  /** The tab the user chose last, and when, by the clock of the window. Until they choose one, it shows the one the agent is at. */
  readonly chosen?: { readonly pageId: string; readonly at: number } | undefined;
  /** The place for the picture, in CSS pixels, and the device pixels in each of them. */
  readonly width: number;
  readonly height: number;
  readonly density: number;
  readonly isTouch?: boolean | undefined;
  /** The `version` of the state it has, and of the picture it shows. */
  readonly state?: number | undefined;
  readonly picture?: number | undefined;
  /** The pictures it has kept. */
  readonly kept?: readonly number[] | undefined;
  /** How long the last answer with a picture was on its way, in milliseconds. */
  readonly took?: number | undefined;
}

export interface PagePicture {
  /** Changes with each new picture. */
  readonly version: number;
  /** The same for the same picture. */
  readonly id: number;
  readonly pageId: string;
  /** How large the page is laid out in it, in its own pixels. Places in the page are given in these. */
  readonly width: number;
  readonly height: number;
  /** Missing when the window has kept it. In Base64. */
  readonly data?: string | undefined;
  readonly type?: 'image/jpeg' | 'image/webp' | undefined;
}

export interface BrowserSight {
  /** Missing when nothing in it is new. */
  readonly state?: BrowserState | undefined;
  readonly picture?: PagePicture | undefined;
  /** How long the call has waited for something new, in milliseconds. */
  readonly waited: number;
}

export type MouseButton = 'left' | 'middle' | 'right' | 'back' | 'forward';

/** One thing the user does in a page. Places are in the pixels of the page. */
export type BrowserAct =
  | { readonly kind: 'move'; readonly x: number; readonly y: number; readonly held?: MouseButton | undefined; readonly keys?: HeldKeys | undefined }
  | { readonly kind: 'press' | 'release'; readonly x: number; readonly y: number; readonly button: MouseButton; readonly clicks: number; readonly keys?: HeldKeys | undefined }
  | { readonly kind: 'wheel'; readonly x: number; readonly y: number; readonly dx: number; readonly dy: number; readonly keys?: HeldKeys | undefined }
  | { readonly kind: 'touch'; readonly type: 'start' | 'move' | 'end' | 'cancel'; readonly points: readonly { readonly id: number; readonly x: number; readonly y: number }[] }
  | {
    readonly kind: 'key';
    readonly type: 'down' | 'up';
    readonly key: string;
    readonly code: string;
    readonly keyCode: number;
    readonly location?: number | undefined;
    readonly isRepeat?: boolean | undefined;
    readonly keys?: HeldKeys | undefined;
    /** On a Mac, the command key does what the control key does elsewhere. */
    readonly isMac?: boolean | undefined;
  }
  /** Text that is there, whatever it was written with. */
  | { readonly kind: 'text'; readonly text: string }
  /** Text that an input method is still working on. */
  | { readonly kind: 'compose'; readonly text: string }
  /** Deletes before the cursor, for keyboards that don't say which key was pressed. */
  | { readonly kind: 'delete'; readonly count: number }
  | { readonly kind: 'paste'; readonly text: string; readonly html?: string | undefined }
  /** `BrowserActed.copied` has what is marked. */
  | { readonly kind: 'copy' | 'cut' }
  /** The answer to `choice`; without a value nothing was chosen. */
  | { readonly kind: 'choose'; readonly value?: string | number | undefined }
  /** The answer to `files`, by the IDs of `browser.view.addFile`; without any, none was chosen. */
  | { readonly kind: 'files'; readonly fileIds: readonly string[] }
  | { readonly kind: 'box'; readonly accept: boolean; readonly text?: string | undefined }
  | { readonly kind: 'go'; readonly address: string }
  | { readonly kind: 'back' | 'forward' | 'reload' | 'stop' }
  | { readonly kind: 'closeTab'; readonly pageId: string };

export interface BrowserActs {
  readonly viewId: string;
  readonly chat?: string | undefined;
  readonly pageId: string;
  /** Counts the calls of a window up, so that one that is sent twice is done once. */
  readonly number: number;
  readonly acts: readonly BrowserAct[];
}

export interface BrowserActed {
  readonly copied?: string | undefined;
}

export interface BrowserFilePiece {
  readonly viewId: string;
  readonly pageId: string;
  /** Named by the window, which gives it back with `files`. */
  readonly fileId: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly offset: number;
  readonly dataBase64: string;
}

/** The step of a reply with which an agent asks the user to use the browser. */
export const ASK_USER_TOOL = 'browser_ask_user';

/** What a notification says of it. */
export const BROWSER_ASKS_TITLE = 'An agent needs you in the browser';

export interface BrowserAsksNote {
  /** The chat with the button that opens the page. */
  readonly sessionId: string;
  readonly text: string;
}

/** Whether a step uses the browser, so that its row leads to the page. */
export const usesBrowser = (toolName: string): boolean => (
  (toolName.startsWith('browser_') && toolName !== 'browser_history_read')
  || toolName === 'payments_window_fill_card' || toolName === 'payments_window_submit_order' || toolName === 'payments_window_bank_check'
);
