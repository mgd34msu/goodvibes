/** The thread that reads the pages of shops: a page can be of any length, and the conversations go on meanwhile. */
import { readBankPage } from './bank-page.ts';
import { readOrderAnswer } from './order-answer-page.ts';
import { readOrderList } from './order-list-page.ts';
import { belongsToApprovedOrder, showsAmount } from './order-result.ts';
import { readApprovedTerms } from './terms-check.ts';

const READERS = { belongsToApprovedOrder, readApprovedTerms, readBankPage, readOrderAnswer, readOrderList, showsAmount };

export type PageReaders = typeof READERS;
export type PageQuestion = { readonly [K in keyof PageReaders]: { readonly reader: K; readonly about: Parameters<PageReaders[K]> } }[keyof PageReaders];
type PageAnswer = ReturnType<PageReaders[keyof PageReaders]>;

declare const self: {
  onmessage: ((event: MessageEvent<PageQuestion>) => void) | null;
  postMessage(answer: PageAnswer): void;
};

function answer(question: PageQuestion): PageAnswer {
  switch (question.reader) {
    case 'belongsToApprovedOrder': return belongsToApprovedOrder(...question.about);
    case 'readApprovedTerms': return readApprovedTerms(...question.about);
    case 'readBankPage': return readBankPage(...question.about);
    case 'readOrderAnswer': return readOrderAnswer(...question.about);
    case 'readOrderList': return readOrderList(...question.about);
    case 'showsAmount': return showsAmount(...question.about);
  }
}

self.onmessage = ({ data }) => self.postMessage(answer(data));
