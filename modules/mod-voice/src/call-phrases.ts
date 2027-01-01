/** What GoodVibes says in a call by itself, in the language that is spoken there, and what the agent is told of the call. */
import { languageOfTag } from '@goodvibes/contracts/text-language';

export type CallPhrase = 'still' | 'question' | 'failed' | 'again';

const ORDER: readonly CallPhrase[] = ['still', 'question', 'failed', 'again'];

/** Work goes on, a card on the screen waits for an answer, the reply has failed, and an answer broke off and is said anew. */
const PHRASES: Readonly<Record<string, readonly [string, string, string, string]>> = {
  en: ['I\'m still working on it.', 'There is a question for you on the screen.', 'That didn\'t work. The chat says why.', 'The answer broke off. Once more.'],
  ar: ['ما زلت أعمل على ذلك.', 'يوجد سؤال على الشاشة.', 'لم ينجح ذلك. السبب موجود في المحادثة.', 'انقطعت الإجابة. مرة أخرى.'],
  cs: ['Ještě na tom pracuji.', 'Na obrazovce je otázka.', 'Nepovedlo se to. Důvod je v chatu.', 'Odpověď se přerušila. Ještě jednou.'],
  da: ['Jeg er stadig i gang.', 'Der er et spørgsmål på skærmen.', 'Det lykkedes ikke. I chatten står hvorfor.', 'Svaret blev afbrudt. En gang til.'],
  de: ['Ich bin noch dabei.', 'Auf dem Bildschirm steht eine Frage.', 'Das hat nicht geklappt. Warum, steht im Chat.', 'Die Antwort ist abgebrochen. Noch einmal.'],
  el: ['Το δουλεύω ακόμα.', 'Υπάρχει μια ερώτηση στην οθόνη.', 'Δεν πέτυχε. Ο λόγος είναι στη συνομιλία.', 'Η απάντηση διακόπηκε. Άλλη μια φορά.'],
  es: ['Sigo con ello.', 'Hay una pregunta en la pantalla.', 'No ha funcionado. El motivo está en el chat.', 'La respuesta se ha cortado. Otra vez.'],
  fa: ['هنوز دارم روی آن کار می‌کنم.', 'یک پرسش روی صفحه است.', 'نشد. دلیلش در گفتگو نوشته شده است.', 'پاسخ قطع شد. یک بار دیگر.'],
  fi: ['Teen sitä vielä.', 'Näytöllä on kysymys.', 'Se ei onnistunut. Syy on chatissa.', 'Vastaus katkesi. Vielä kerran.'],
  fr: ['Je suis encore dessus.', 'Il y a une question à l\'écran.', 'Ça n\'a pas marché. La raison est dans le chat.', 'La réponse s\'est interrompue. Je recommence.'],
  he: ['אני עדיין עובד על זה.', 'יש שאלה על המסך.', 'זה לא הצליח. הסיבה כתובה בצ\'אט.', 'התשובה נקטעה. עוד פעם.'],
  hi: ['मैं अभी भी इस पर काम कर रहा हूँ।', 'स्क्रीन पर एक सवाल है।', 'यह नहीं हो पाया। कारण चैट में लिखा है।', 'जवाब बीच में रुक गया। एक बार फिर।'],
  hu: ['Még dolgozom rajta.', 'Van egy kérdés a képernyőn.', 'Nem sikerült. Az oka a csevegésben van.', 'A válasz megszakadt. Még egyszer.'],
  id: ['Saya masih mengerjakannya.', 'Ada pertanyaan di layar.', 'Itu tidak berhasil. Alasannya ada di obrolan.', 'Jawabannya terputus. Sekali lagi.'],
  it: ['Ci sto ancora lavorando.', 'C\'è una domanda sullo schermo.', 'Non ha funzionato. Il motivo è nella chat.', 'La risposta si è interrotta. Ancora una volta.'],
  ja: ['まだ作業中です。', '画面に質問があります。', 'うまくいきませんでした。理由はチャットにあります。', '回答が途切れました。もう一度言います。'],
  ko: ['아직 작업 중입니다.', '화면에 질문이 있습니다.', '잘 되지 않았습니다. 이유는 채팅에 있습니다.', '답변이 끊겼습니다. 다시 말씀드리겠습니다.'],
  nb: ['Jeg holder fortsatt på.', 'Det er et spørsmål på skjermen.', 'Det gikk ikke. I chatten står det hvorfor.', 'Svaret ble avbrutt. En gang til.'],
  nl: ['Ik ben er nog mee bezig.', 'Er staat een vraag op het scherm.', 'Dat is niet gelukt. In de chat staat waarom.', 'Het antwoord brak af. Nog een keer.'],
  pl: ['Jeszcze nad tym pracuję.', 'Na ekranie jest pytanie.', 'Nie udało się. Powód jest na czacie.', 'Odpowiedź się urwała. Jeszcze raz.'],
  pt: ['Ainda não terminei.', 'Há uma pergunta para responder.', 'Não funcionou. O motivo está no chat.', 'A resposta foi interrompida. Mais uma vez.'],
  ro: ['Încă lucrez la asta.', 'Pe ecran este o întrebare.', 'Nu a mers. Motivul este în chat.', 'Răspunsul s-a întrerupt. Încă o dată.'],
  ru: ['Я ещё работаю над этим.', 'На экране есть вопрос.', 'Не получилось. Причина указана в чате.', 'Ответ прервался. Ещё раз.'],
  sk: ['Ešte na tom pracujem.', 'Na obrazovke je otázka.', 'Nepodarilo sa to. Dôvod je v chate.', 'Odpoveď sa prerušila. Ešte raz.'],
  sv: ['Jag håller fortfarande på.', 'Det finns en fråga på skärmen.', 'Det gick inte. I chatten står varför.', 'Svaret avbröts. En gång till.'],
  th: ['ยังทำอยู่', 'มีคำถามอยู่บนหน้าจอ', 'ไม่สำเร็จ เหตุผลอยู่ในแชท', 'คำตอบขาดไป ขอพูดใหม่อีกครั้ง'],
  tr: ['Hâlâ üzerinde çalışıyorum.', 'Ekranda bir soru var.', 'Olmadı. Nedeni sohbette yazıyor.', 'Yanıt yarıda kesildi. Bir kez daha.'],
  uk: ['Я ще працюю над цим.', 'На екрані є запитання.', 'Не вийшло. Причина вказана в чаті.', 'Відповідь перервалася. Ще раз.'],
  vi: ['Tôi vẫn đang làm.', 'Có một câu hỏi trên màn hình.', 'Không được. Lý do có trong cuộc trò chuyện.', 'Câu trả lời bị ngắt. Nói lại từ đầu.'],
  zh: ['我还在处理。', '屏幕上有一个问题。', '没有成功，原因写在聊天里。', '回答中断了。再说一遍。'],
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
