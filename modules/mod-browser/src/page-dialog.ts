/** A message or question box that a page has opened. Everything on the page stands still until it is answered. */
export interface PageBox {
  readonly type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  readonly message: string;
  /** The text a prompt box is filled in with. */
  readonly defaultText?: string | undefined;
}

export function readPageBox(params: Record<string, unknown>): PageBox {
  const type = params['type'];
  const defaultText = params['defaultPrompt'];
  return {
    type: type === 'confirm' || type === 'prompt' || type === 'beforeunload' ? type : 'alert',
    message: typeof params['message'] === 'string' ? params['message'] : '',
    ...(type === 'prompt' && typeof defaultText === 'string' && defaultText ? { defaultText } : {}),
  };
}

/** Thrown for whatever needs an answer from the page while a box is open on it. */
export class PageBoxOpenError extends Error {
  /** `interrupted` is the call that was already running on the page when the box opened. */
  constructor(readonly interrupted?: string) {
    super('A box is open on this page, and nothing on the page works until it is answered. browser_snapshot shows it and browser_dialog answers it.');
    this.name = 'PageBoxOpenError';
  }
}

/** The box in words for the agent. */
export function describePageBox(box: PageBox): string {
  switch (box.type) {
    case 'alert':
      return `The page shows a message box: "${box.message}"\nNothing on the page works until you close it with browser_dialog.`;
    case 'confirm':
      return `The page asks in a box: "${box.message}"\nNothing on the page works until you answer with browser_dialog: accept true for OK, false for Cancel.`;
    case 'prompt':
      return `The page asks for a text in a box: "${box.message}"${box.defaultText !== undefined ? ` (filled in: "${box.defaultText}")` : ''}\nNothing on the page works until you answer with browser_dialog: accept true with the text, or accept false for Cancel.`;
    case 'beforeunload':
      return 'The page asks whether to leave it: what was entered on it may be lost.\nNothing on the page works until you answer with browser_dialog: accept true to leave, false to stay.';
  }
}
