/** What GoodVibes says in a call by itself, in the language that is spoken there, and what the agent is told of the call. */
import { languageOfTag } from '@goodvibes/contracts/text-language';

export type CallPhrase = 'still' | 'question' | 'failed';

const ORDER: readonly CallPhrase[] = ['still', 'question', 'failed'];

/** Work goes on, a card on the screen waits for an answer, and the reply has failed. */
const PHRASES: Readonly<Record<string, readonly [string, string, string]>> = {
  en: ['I\'m still working on it.', 'There is a question for you on the screen.', 'That didn\'t work. The chat says why.'],
  ar: ['ما زلت أعمل على ذلك.', 'يوجد سؤال على الشاشة.', 'لم ينجح ذلك. السبب موجود في المحادثة.'],
  cs: ['Ještě na tom pracuji.', 'Na obrazovce je otázka.', 'Nepovedlo se to. Důvod je v chatu.'],
  da: ['Jeg er stadig i gang.', 'Der er et spørgsmål på skærmen.', 'Det lykkedes ikke. I chatten står hvorfor.'],
  de: ['Ich bin noch dabei.', 'Auf dem Bildschirm steht eine Frage.', 'Das hat nicht geklappt. Warum, steht im Chat.'],
  el: ['Το δουλεύω ακόμα.', 'Υπάρχει μια ερώτηση στην οθόνη.', 'Δεν πέτυχε. Ο λόγος είναι στη συνομιλία.'],
  es: ['Sigo con ello.', 'Hay una pregunta en la pantalla.', 'No ha funcionado. El motivo está en el chat.'],
  fa: ['هنوز دارم روی آن کار می‌کنم.', 'یک پرسش روی صفحه است.', 'نشد. دلیلش در گفتگو نوشته شده است.'],
  fi: ['Teen sitä vielä.', 'Näytöllä on kysymys.', 'Se ei onnistunut. Syy on chatissa.'],
  fr: ['Je suis encore dessus.', 'Il y a une question à l\'écran.', 'Ça n\'a pas marché. La raison est dans le chat.'],
  he: ['אני עדיין עובד על זה.', 'יש שאלה על המסך.', 'זה לא הצליח. הסיבה כתובה בצ\'אט.'],
  hi: ['मैं अभी भी इस पर काम कर रहा हूँ।', 'स्क्रीन पर एक सवाल है।', 'यह नहीं हो पाया। कारण चैट में लिखा है।'],
  hu: ['Még dolgozom rajta.', 'Van egy kérdés a képernyőn.', 'Nem sikerült. Az oka a csevegésben van.'],
  id: ['Saya masih mengerjakannya.', 'Ada pertanyaan di layar.', 'Itu tidak berhasil. Alasannya ada di obrolan.'],
  it: ['Ci sto ancora lavorando.', 'C\'è una domanda sullo schermo.', 'Non ha funzionato. Il motivo è nella chat.'],
  ja: ['まだ作業中です。', '画面に質問があります。', 'うまくいきませんでした。理由はチャットにあります。'],
  ko: ['아직 작업 중입니다.', '화면에 질문이 있습니다.', '잘 되지 않았습니다. 이유는 채팅에 있습니다.'],
  nb: ['Jeg holder fortsatt på.', 'Det er et spørsmål på skjermen.', 'Det gikk ikke. I chatten står det hvorfor.'],
  nl: ['Ik ben er nog mee bezig.', 'Er staat een vraag op het scherm.', 'Dat is niet gelukt. In de chat staat waarom.'],
  pl: ['Jeszcze nad tym pracuję.', 'Na ekranie jest pytanie.', 'Nie udało się. Powód jest na czacie.'],
  pt: ['Ainda não terminei.', 'Há uma pergunta para responder.', 'Não funcionou. O motivo está no chat.'],
  ro: ['Încă lucrez la asta.', 'Pe ecran este o întrebare.', 'Nu a mers. Motivul este în chat.'],
  ru: ['Я ещё работаю над этим.', 'На экране есть вопрос.', 'Не получилось. Причина указана в чате.'],
  sk: ['Ešte na tom pracujem.', 'Na obrazovke je otázka.', 'Nepodarilo sa to. Dôvod je v chate.'],
  sv: ['Jag håller fortfarande på.', 'Det finns en fråga på skärmen.', 'Det gick inte. I chatten står varför.'],
  th: ['ยังทำอยู่', 'มีคำถามอยู่บนหน้าจอ', 'ไม่สำเร็จ เหตุผลอยู่ในแชท'],
  tr: ['Hâlâ üzerinde çalışıyorum.', 'Ekranda bir soru var.', 'Olmadı. Nedeni sohbette yazıyor.'],
  uk: ['Я ще працюю над цим.', 'На екрані є запитання.', 'Не вийшло. Причина вказана в чаті.'],
  vi: ['Tôi vẫn đang làm.', 'Có một câu hỏi trên màn hình.', 'Không được. Lý do có trong cuộc trò chuyện.'],
  zh: ['我还在处理。', '屏幕上有一个问题。', '没有成功，原因写在聊天里。'],
};

/** In another language than these it is only shown on the screen. */
export const phraseIn = (tag: string, phrase: CallPhrase): string | undefined => PHRASES[languageOfTag(tag)]?.[ORDER.indexOf(phrase)];

/**
 * Words that no thought ends with. Speech recognition may put a full stop behind them all the same. Those that can stand
 * at the end ("Turn it on.") are not among them.
 */
const GOING_ON: Readonly<Record<string, string>> = {
  en: 'and but or because the a an of if my your um uh er',
  cs: 'a ale nebo protože že v na s z do pro o když ehm',
  da: 'og men eller fordi at en et hvis øh',
  de: 'und aber oder weil dass der den dem ein eine einen einem von für im am wenn mein dein äh ähm hm',
  es: 'y e pero o u porque que el los las un una de del al en con por mi tu eh',
  fi: 'ja mutta tai koska että jos öö',
  fr: 'et mais ou parce que le la les un une de du des au dans sur pour avec si mon ma mes euh',
  hu: 'és de vagy mert hogy a az egy ha öö',
  id: 'dan tapi atau karena yang di ke dari untuk dengan kalau eh',
  it: 'e ma o che il lo la i gli le un uno una di del della al in con per se ehm',
  nb: 'og men eller fordi at en et hvis eh',
  nl: 'en maar of omdat de het een van voor als mijn eh uhm',
  pl: 'i a ale lub albo bo że w na z do dla o jeśli yyy eee',
  pt: 'e mas ou porque que o a os as um uma de do da em no na com para por se é',
  ro: 'și dar sau pentru că un o de la în pe cu dacă ăă',
  ru: 'и а но или в на с к для о если э эм',
  sk: 'a ale alebo pretože že v na s z do pre o keď ehm',
  sv: 'och men eller att en ett eh',
  tr: 've ama veya çünkü ki bir eğer ııı',
  uk: 'і та а але або бо в у на з до для о якщо е',
};
const wordsAfter = new Map(Object.entries(GOING_ON).map(([language, words]) => [language, new Set(words.split(' '))]));

/** How a text sounds that was just said: a question, a whole sentence, one in the middle, or without a sign of it. */
export function endingOf(text: string, language: string): 'question' | 'sentence' | 'open' | 'untold' {
  const said = text.trim().replace(/["'”’»」』)\]]+$/u, '');
  const spoken = languageOfTag(language);
  // Greek asks with a semicolon
  if (/[?؟？\u037e]$/.test(said) || (spoken === 'el' && said.endsWith(';'))) return 'question';
  if (/(?:\.\.|…|[,;:，、；：])$/.test(said)) return 'open';
  const last = /([\p{L}\p{M}'’]+)[\s.!।。]*$/u.exec(said)?.[1]?.toLowerCase();
  if (last !== undefined && wordsAfter.get(spoken)?.has(last)) return 'open';
  return /[.!۔।॥။።。．！｡]$/.test(said) ? 'sentence' : 'untold';
}

export const CALL_NOTE = '[On a Call]\n'
  + 'The user is talking with you. What they say is written down for you, so a name or a rare word can be wrong, and your answer is read aloud to them while you write it. '
  + 'Answer the way one speaks: in the language they speak, briefly, in plain whole sentences, with what matters most first. Write no tables, lists, headings, links or code, '
  + 'unless they ask for something that has to be read. A block of code is not read aloud, so say in a sentence that it is in the chat. '
  + 'Before you do something that takes more than a moment, say in one short sentence what you are going to do. '
  + 'When they say something while you work, your work is stopped for it: answer it, and go on with your work unless they want something else. '
  + 'A card on their screen that asks for their approval is only answered by a tap on it, not by what they say.';

/** @param heard the end of what they have heard, empty when it was nothing */
export const cutShortNote = (heard: string): string => (heard === ''
  ? '[Interrupted]\nThe user began to speak before they had heard anything of your last answer.'
  : `[Interrupted]\nThe user began to speak while your last answer was read aloud. They have not heard what comes after: “${heard}”`);
