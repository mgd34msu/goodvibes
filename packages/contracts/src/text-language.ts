/**
 * The language a text is written in, by its script and by the words, letters and endings each language uses most. It is
 * asked for each text that is read aloud, so it costs well under a millisecond and needs nobody else. The web app loads it
 * when its browser speaks, so it stands apart from the schemas.
 */
import { speechLanguage } from './speech-language.ts';

/** Scripts of one language. Chinese characters are also in Japanese texts, which have others of their own beside them. */
const SCRIPT_LANGUAGES: Readonly<Record<string, string>> = {
  Hiragana: 'ja', Katakana: 'ja', Hangul: 'ko', Han: 'zh', Greek: 'el', Hebrew: 'he', Thai: 'th', Lao: 'lo', Khmer: 'km', Myanmar: 'my',
  Georgian: 'ka', Armenian: 'hy', Ethiopic: 'am', Bengali: 'bn', Gujarati: 'gu', Gurmukhi: 'pa', Tamil: 'ta', Telugu: 'te', Kannada: 'kn',
  Malayalam: 'ml', Sinhala: 'si',
};

/** The words each language uses most, and those an answer often has, by script. The language named first is the one with most speakers. */
const WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Latin: {
    en: 'the of and to in is it you that was for on are with as be this have from or one had by not but what all were we when your can there an '
      + 'each which do how their if will up other about out then them these so some her would make him into has two more very after now our just '
      + 'any over no new done sure here i my me at could should did does been its they he she s t re ll ve don isn yes tomorrow today nothing '
      + 'found saved created deleted sent reminder both second first file error message hello hi thanks thank welcome sorry please next last week '
      + 'day time still everything get see know want need let may might come once run runs work works use used make take back well because before again',
    es: 'de la que el en y a los se del las un por con no una su para es al lo como más o pero sus le ha me si sin sobre este ya entre cuando '
      + 'todo esta ser son dos también fue había era muy hasta desde está mi porque qué han yo hay vez puede todos todas así nos tiene uno donde '
      + 'bien mismo ese ahora cada otro después te aunque eso hace otra tú puedes hoy mañana tienes he listo nuevo nueva sí aquí nada encontrado '
      + 'guardado creado eliminado enviado recordatorio segunda primera archivo error mensaje hola gracias perdón próximo última semana día algo quieres',
    pt: 'de a o que e do da em um para é com não uma os no se na por mais as dos como mas foi ao ele das tem à seu sua ou ser quando muito há nos '
      + 'já está eu também só pelo pela até isso ela entre era depois sem mesmo aos ter quem nas me esse eles estão você foram essa nem meu às '
      + 'minha têm qual será nós tenho este dele te vocês agora hoje amanhã pode quer aqui pronto novo nova sim todos todas são nada encontrei '
      + 'encontrado guardado salvo criado apagado enviado lembrete duas segunda primeira arquivo erro mensagem olá obrigado obrigada desculpe próximo '
      + 'última semana dia ainda algo',
    fr: 'de la le et les des en un du une que est pour qui dans a par plus pas au sur ne se ce il sont avec son ont aux d l c s n j m t qu cette '
      + 'ses mais comme on ou si leur y dont elle deux ces tous être fait même aussi bien peut nous vous je tu me te mon ma votre vos notre très '
      + 'sans où été avez avons ai as suis êtes maintenant demain aujourd hui voici toutes tout nouveau nouvelle oui à rien trouvé enregistré créé '
      + 'supprimé envoyé rappel première seconde fichier erreur message bonjour merci désolé prochain dernière semaine jour temps encore chose voulez veux',
    de: 'der die das und ist in zu den nicht von sie mit dem sich auf für ein eine einen einer eines im es an werden aus er hat dass wir ich du '
      + 'mir mich dir haben habe hast sind war wird bei noch wie nur oder aber auch nach am um als wenn kann kannst kein keine keinen mehr zum '
      + 'zur vom jetzt hier schon dann alle alles sehr ja nein neue neuen uhr morgen heute fertig gibt wurde wurden soll dich ihr klar nichts '
      + 'gefunden gespeichert erstellt gelöscht gesendet erinnerung beide zweite erste datei fehler nachricht hallo danke bitte gern gerne leider '
      + 'nächste letzte woche tag zeit etwas möchtest mein meine meinen dein deine deinen unser wieder immer',
    id: 'yang dan di ini untuk dengan dari itu dalam pada tidak akan adalah ke ada saya anda kami kita mereka dia bisa dapat atau juga karena oleh '
      + 'sudah telah lebih lagi hanya seperti semua sekarang sini besok hari baru sangat kamu bahwa tersebut satu jika belum apa selesai ya '
      + 'berhasil ditemukan disimpan dibuat dihapus dikirim pengingat kedua pertama berkas kesalahan pesan halo terima kasih maaf minggu',
    vi: 'và của là có không được cho một trong với các này đã để những người khi từ đến như ở tôi bạn chúng ta anh chị em nó cũng sẽ về nhưng còn '
      + 'ra vào lại rất bây giờ tất cả hôm nay ngày mai mới thể xong rồi đang bị theo hay tìm thấy lưu',
    it: 'di e il la che in un a per è una non sono da con si del della le dei nel al ha ma come più i gli lo delle o anche alla ed se su ne '
      + 'questo questa ci mi ti vi io tu lui lei noi voi loro hai ho abbiamo tutto tutti tutte stato era essere quando molto già ora adesso oggi '
      + 'domani puoi può qui fatto dal dalla nella sul sulla dell all nell l quindi perché cosa nuovo nuova pronto sì niente nulla trovato salvato '
      + 'creato eliminato inviato promemoria entrambe seconda prima errore messaggio ciao grazie prego scusa prossimo ultima settimana giorno ancora '
      + 'vuoi bene dopo poi così ogni sempre',
    tr: 've bir bu için ile de da çok daha ne gibi olarak ama en kadar var sonra değil olan mi mı ben sen biz siz onlar şu o her şey ki ya veya '
      + 'yok şimdi bütün tüm burada bugün yarın yeni hazır tamam ise artık ancak göre evet hayır hiçbir bulunamadı kaydedildi oluşturuldu silindi '
      + 'gönderildi hatırlatma ikinci ilk dosya hata mesaj merhaba teşekkürler lütfen üzgünüm sonraki son hafta gün zaman',
    pl: 'w i na z do się nie to że jest o jak po co tak za od ale dla przez był czy być są już tylko było tym ich jego jej może ten ta te tego tej '
      + 'który która które oraz ze by mnie mam masz ma możesz można teraz wszystkie wszystko bardzo jeszcze tu ja ty on ona my wy oni cię mi '
      + 'jutro dziś gotowe a u pod przy nowy nowa nową brak nic znaleziono zapisane zapisano utworzono usunięto wysłano przypomnienie obie druga '
      + 'pierwsza plik błąd wiadomość cześć dziękuję proszę niestety następny ostatni tydzień dzień czas coś',
    nl: 'de het een en van ik te dat die in is niet zijn op aan met er voor maar om hem dan zou of wat mijn dit zo door over ze zich bij ook tot '
      + 'je mij uit daar haar naar heb hoe heeft hebben deze u want nog zal zij nu geen omdat iets worden toch al waren veel meer doen toen moet '
      + 'ben zonder kan kunt hun dus alles onder ja hier wie werd wordt ons na wil uw andere alle klaar nieuwe morgen vandaag uur niets gevonden '
      + 'opgeslagen gemaakt verwijderd verzonden herinnering beide tweede eerste bestand fout bericht hallo dank bedankt graag helaas volgende '
      + 'laatste week dag tijd wilt jouw',
    ro: 'de și în a la cu pe un o nu să din care este ce mai se pentru au sunt am fi ca ai le lui dar sau că îi îl iar acest această dacă când '
      + 'toate tot fost era după fără eu tu el ea noi voi ei acum aici azi mâine poți puteți poate foarte prin unei unui al ale lor gata nou nouă '
      + 'da nimic găsit salvat creat șters trimis doua prima fișierul eroare mesaj bună mulțumesc rog regret următoarea ultima săptămână ziua ceva',
    sv: 'och att det i en jag hon som han på den med var sig för så till är men ett om hade de av mig du henne då sin nu har inte hans skulle där '
      + 'min man vid kunde något från ut när efter upp vi dem vara vad över än dig kan här ha mot alla under någon eller allt mycket denna detta '
      + 'utan varit hur ingen ni bli blev oss din dessa några blir er vår varför varje klart ny nya ja nej idag imorgon ska inga ditt inget hittades '
      + 'sparad sparat skapad borttagen skickat påminnelse båda andra första fel meddelande hej tack tyvärr nästa sista vecka klockan',
    cs: 'a v se na je to že s z do o i ve jsem by si ale pro ne po jako být tak bylo od byl už jak jen k co jeho za který která které jsou u ten '
      + 'ta tím tom není nebo má máte můžete mohu mám bude také při kde když aby já ty on ona my vy oni vám mi mě teď všechny všechno velmi zde '
      + 'dnes zítra hotovo nový nová novou ano žádné nic nenalezeno uloženo vytvořeno smazáno odesláno připomínka obě druhá první soubor chyba '
      + 'zpráva ahoj děkuji prosím bohužel další poslední týden den čas něco váš minut',
    hu: 'a az és hogy nem is egy van ez el meg de ha csak már mint még azt volt ki lesz vagy mert most én te ő mi minden kell lehet nagyon itt ott '
      + 'ma holnap után között ezt ami aki amely sem fel be le vannak vagyok tudod új kész igen nincs nincsenek semmit semmi találtam mentve '
      + 'létrehozva törölve elküldve emlékeztető mindkettő második első fájl hiba üzenet szia köszönöm kérem sajnos következő utolsó hét nap idő '
      + 'valami elkészült',
    fil: 'ang ng sa na mga ay at ito si ko mo ka niya ako ikaw siya kami tayo sila hindi may mayroon para kung kang ba lang din rin po opo wala '
      + 'nang bago ngayon bukas dito lahat maaari iyon iyong aking pero dahil ni tapos oo salamat',
    sw: 'na ya wa kwa ni katika za la kuwa cha hii huo hiyo au kama lakini pia yake wake yangu yako wewe mimi sisi wao yeye sasa hapa leo kesho '
      + 'yote wote si hakuna baada hadi tu sana mpya jipya vya hilo hili unaweza ninaweza kila ndiyo asante kutoka kabla saa',
    ms: 'yang dan di ini untuk dengan dari itu dalam pada tidak akan adalah ke ada saya anda kami kita mereka dia boleh dapat atau juga kerana '
      + 'oleh sudah telah lebih lagi hanya seperti semua sekarang sini esok hari baharu baru sangat awak bahawa tersebut satu jika belum apa '
      + 'selesai ialah kini tetapi daripada kepada sahaja siap ya berjaya dijumpai disimpan dihantar peringatan kedua pertama fail ralat mesej '
      + 'terima kasih maaf minggu minit',
    hr: 'i je u se na da za su od s a ne o koji kao što iz to će do ili samo ako bi bio bilo bila nije sve više po može možete možeš sam si smo '
      + 'ste ja ti on ona mi vi oni ima imam imate sada svi vrlo ovdje danas sutra kad kada gdje nakon prije također već novi novu nova gotovo '
      + 'ništa pronađeno spremljeno stvoreno izbrisano poslano podsjetnik druga prva datoteka pogreška poruka hvala molim nažalost sljedeći tjedan '
      + 'dan vrijeme nešto vaš minuta ranije',
    da: 'og i jeg det at en den til er som på de med han af for ikke der var mig sig men et har om vi min havde ham hun nu over da fra du ud sin '
      + 'dem os op man hans hvor eller hvad skal selv her alle vil blev kunne ind når være noget ville deres efter ned skulle denne end dette '
      + 'også under have dig hende mine alt meget disse hvis din dit nogle blive mange bliver hendes været færdig ny nye ja nej dag morgen kan ingen '
      + 'intet fundet gemt oprettet slettet sendt påmindelse begge anden første fejl besked hej tak desværre næste sidste uge klokken før uden',
    nb: 'og i jeg det at en et den til er som på de med han av ikke der så var meg seg men har om vi min ha hadde hun nå over da ved fra du ut sin '
      + 'dem oss opp man kan hans hvor eller hva skal selv her alle vil bli ble blitt kunne inn når være noen noe ville dere deres etter ned '
      + 'skulle denne for deg mot å hvorfor dette disse uten hvordan ingen din ditt blir vår hvem hvis både bare enn fordi før mange også vært '
      + 'ferdig ny nye ja nei dag morgen henne ingenting funnet lagret opprettet slettet sendt påminnelse begge andre første feil melding hei takk '
      + 'dessverre neste siste uke klokken',
    fi: 'ja on ei se että oli hän mutta en ovat kun mikä niin kuin myös tai jos nyt joka ole sen minä sinä me te he tämä ollut kaikki vain jo voi '
      + 'voit voin siitä mitä sitä olen olet hyvin täällä tänään huomenna uusi uuden sekä ne jossa sitten vielä valmis kyllä uusia mitään löytynyt '
      + 'tallennettu luotu poistettu lähetetty muistutus molemmat toinen ensimmäinen tiedosto virhe viesti hei kiitos seuraava viime viikko päivä '
      + 'aika kello',
    sk: 'a v sa na je to že s z do o aj vo som by si ale pre nie po ako byť tak bolo od bol už len k čo jeho za ktorý ktorá ktoré sú u ten tá '
      + 'tým tom alebo má máte môžete môžem mám bude tiež pri kde keď aby ja ty on ona my vy oni vám mi ma teraz všetky všetko veľmi tu dnes '
      + 'zajtra hotové nový nová novú áno žiadne nič uložené vytvorené odoslané pripomienka obe druhá prvý súbor chyba správa ahoj ďakujem prosím '
      + 'bohužiaľ ďalší posledný týždeň deň čas niečo váš minút',
    sl: 'in je v na da se za so ki pa z s tudi ne po kot bi od iz do o ali še ni to ta kako kaj če bil bilo bila več pri lahko jaz ti on ona mi '
      + 'vi oni sem si smo ste imam imaš ima zdaj vsi vse zelo tukaj danes jutri novo nova nov že samo ko ter bo kje končano ja nič najdeno '
      + 'shranjeno ustvarjeno izbrisano poslano opomnik druga prva datoteka napaka sporočilo hvala prosim žal naslednji zadnji teden dan čas nekaj '
      + 'vaš prej minut ob',
    ca: 'de la el i a que en un per amb una els les del al no es és dels més com o pel ha si però seva seu són va ser aquest aquesta també ja '
      + 'molt on quan tot hi ho us et em li ens ara aquí està sense fins entre he has han pot podeu pots fet tens avui demà nou nova l d s n m '
      + 'això perquè totes tots sí res trobat desat enviat recordatori segona primera fitxer missatge hola gràcies setmana dia teu teva abans',
    gl: 'de a o que e do da en un para é con non unha os no se na por máis as dos como pero foi ao el das ten á seu súa ou ser cando moito hai nos '
      + 'xa está eu tamén só polo pola ata iso ela entre era despois sen mesmo aos ter nas me ese están foron ti te agora hoxe mañá pode aquí '
      + 'podes feito novo nova teño si todas todos son nada atopado gardado ficheiro mensaxe ola grazas',
    lt: 'ir yra į kad su iš tai ar bet kaip nuo jo buvo už kurie aš tu mes jūs jis ji ne nėra per po dar tik jau taip pat dėl apie arba jei visi '
      + 'dabar gali galite čia labai šis ši ką bus šiandien rytoj naują naujas ant prie viskas todėl nieko rasta ačiū',
    lv: 'un ir ar no uz par kas ka tas bet lai vai pie kā to nav bija es tu mēs jūs viņš viņa tā šis šī arī pēc tikai ja jau visi tagad var varat '
      + 'šeit ļoti ko tiek būs šodien rīt jauno jauna gatavs esmu jā nekas atrasts paldies',
    et: 'ja on ei see et oli ta aga kui mis ka ning või ma sa me te nad seda kes oma nii siis veel juba kõik nüüd siin väga olen oled saab saate '
      + 'saan pole tema selle täna homme uus uue üks valmis ära jah uusi midagi leitud salvestatud aitäh kell teie sinu minutit',
    is: 'og að í á sem er ekki var það en til við með hann um af fyrir hún þetta ég þú eru hefur voru þeir því eða frá verið svo þá mér mig þér '
      + 'upp alla allt núna hér nú sé öll getur vera minn já nei nýja nýtt tilbúið dag morgun engin takk',
    sq: 'të e në dhe një i për me që nga është së u ka si por nuk më janë ishte do se ai ajo unë ti ne ju ata kjo ky këtë edhe mund tani gjitha '
      + 'këtu shumë sot nesër gati pas deri kur nëse kam ke ri re po',
    eu: 'eta da ez bat du ere dira izan zuen dute zen egin baina hau hori batean nahi edo oso orain ditu naiz zara gara guztiak hemen gaur bihar '
      + 'berri berria duen dut duzu dago daude dezakezu baino gabe beste prest bai',
    af: 'die het nie is en van ek in jy dat om te my hy sy ons hulle wat met vir op aan hierdie daar kan sal nou al ook maar as by uit so een was '
      + 'word moet baie jou geen dit klaar nuwe alle môre vandag ja hier of tot hom haar',
    az: 'və bu bir üçün ilə də da ki olan olaraq daha çox var o mən sən biz siz onlar ən kimi sonra amma yox indi bütün burada bu gün sabah yeni '
      + 'hazırdır bilərsiniz deyil idi isə hər nə bəli',
    uz: 'va bu bir uchun bilan ham yoki emas edi men sen biz siz ular har endi barcha yangi juda bor yoʻq keyin lekin shu deb qilish mumkin '
      + 'boʻlgan kerak bugun ertaga hozir esa ha tayyor',
    jv: 'lan ing sing iki kanthi ora saka kang ana wis bisa kanggo aku sampeyan kowe kita dheweke iku yen nanging uga kabeh saiki kene dina sesuk '
      + 'anyar karo menyang apa durung amarga',
    su: 'jeung dina nu anu ka ti di ieu éta teu henteu tina pikeun sareng geus parantos tiasa abdi kuring anjeun manéhna urang lamun tapi ogé '
      + 'sadaya kabéh ayeuna dieu isukan anyar nyaéta sabab',
    zu: 'futhi ukuthi manje konke zonke ngoba noma uma kanye lapha namhlanje kusasa kodwa kakhulu wena mina entsha ukuze yebo cha',
    xh: 'kwaye ukuba ngoku konke zonke okanye kunye apha namhlanje ngomso kodwa kakhulu wena mna entsha ukuze hayi enkosi emva phambi ukusuka',
  },
  Cyrillic: {
    ru: 'и в не на что я с он а как это по но к у за из от все его то же вы ты мы она они так было есть для быть если уже или ещё еще до вас мне '
      + 'меня нет только когда теперь сейчас здесь очень сегодня завтра можно можете можешь готово новый новую новых всё при об со чтобы бы да ничего',
    uk: 'і в не на що я з він а як це по але до у за із від всі його та ж ви ти ми вона вони так було є для бути якщо вже або ще вас мені мене '
      + 'немає тільки коли тепер зараз тут дуже сьогодні завтра можна можете можеш готово новий нову нових усі усе при про щоб б й нічого не',
    bg: 'и в не на че аз с той а как това по но към у за от все го то вие ти ние тя те така беше е са да се ще бъде ако вече или още до ви ми ме '
      + 'няма само кога когато сега тук много днес утре може можете можеш готово нов нова новата всички при със във който която си нищо',
    sr: 'и у не на да ја с он а како ово по али ка за од све га то ви ти ми она они тако било је су се ће бити ако већ или још до вас ме мене '
      + 'нема само када сада овде веома данас сутра може можете готово нова нову сви при који која си сам смо ништа',
    kk: 'және мен бұл үшін бар жоқ емес бір да де ол біз сіз олар енді барлық жаңа қазір мұнда бүгін ертең өте болады бойынша деп дайын',
    mk: 'и во не на дека јас со тој а како ова по но кон за од го тоа вие ти ние таа тие така беше е се да ќе биде ако веќе или уште до ви ми ме '
      + 'нема само кога сега тука многу денес утре може можете готово нова новата сите при кој која си ја ги ништо',
    mn: 'нь би энэ бол байна юм та тэр бид болон ч бүх одоо шинэ энд өнөөдөр маргааш маш байгаа гэж дээр болсон үгүй бэлэн',
  },
  Arabic: {
    ar: 'من في على إلى أن هذا هذه التي الذي لا ما كان مع عن هو هي لم قد تم كل بعد أو و الآن يمكنك جميع لقد أنا أنت نعم ليس هناك غدا اليوم',
    ur: 'ہے کے کی کا میں سے اور نے کو یہ ہیں کر پر نہیں ہو گیا تھا تو بھی آپ ہم وہ اب تمام کل آج لیے ایک جی',
    fa: 'از در به که این را با است برای آن می شد شده هم من تو شما ما یک نیست کرد کردم کنید همه اکنون فردا امروز یا هر اما دارد بود تا بله',
  },
  Devanagari: {
    hi: 'है के में की का से और को यह हैं ने पर नहीं कर हो गया गई था आप मैं हम वह अब सभी कल आज एक लिए भी तो रहे रही कि मैंने हाँ कुछ',
    mr: 'आहे आणि च्या मध्ये ते हे ही या आहेत नाही केली केले मी तुम्ही आम्ही आता सर्व उद्या आज एक साठी पण होते झाले झाली ला करू शकता होय तुमचे काहीही',
    ne: 'छ र को मा लाई छन् यो हो भयो छु गर्न तपाईं म हामी अब सबै भोलि आज एक लागि पनि छैन गरेको भएको मैले सक्नुहुन्छ सकियो',
  },
};

/** Letters only some languages have. */
const LETTERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/ß/u, 'de'], [/[äöü]/u, 'de sv fi et tr az hu sk'], [/ñ/u, 'es gl eu fil'], [/[ãõ]/u, 'pt et vi'], [/ç/u, 'pt fr ca tr az sq'], [/[êèùûœ]/u, 'fr'],
  [/[ìòù]/u, 'it'], [/l·l/u, 'ca'], [/[șțşţă]/u, 'ro tr az'], [/[șț]/u, 'ro'], [/[æø]/u, 'da nb is'], [/å/u, 'da nb sv'], [/[ðþ]/u, 'is'],
  [/[łżźśćńąę]/u, 'pl'], [/[ěřů]/u, 'cs'], [/[ľĺŕô]/u, 'sk'], [/[šž]/u, 'cs sk sl hr lt lv et'], [/č/u, 'cs sk sl hr lt lv'], [/[ćđ]/u, 'hr'],
  [/[őű]/u, 'hu'], [/[ķļņģā]/u, 'lv'], [/[ėųūį]/u, 'lt'], [/ë/u, 'sq nl af'], [/ə/u, 'az'], [/[ğı]/u, 'tr az'], [/ʻ/u, 'uz'],
  [/[ơưđạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/u, 'vi'],
  [/[ыэё]/u, 'ru kk mn'], [/ё/u, 'ru'], [/[їєґ]/u, 'uk'], [/і/u, 'uk kk'], [/ъ/u, 'bg'], [/[љњџј]/u, 'sr mk'], [/[ђћ]/u, 'sr'], [/[ќѓѕ]/u, 'mk'],
  [/[қңғұәһ]/u, 'kk'], [/[үө]/u, 'mn kk'],
  [/[ةىإأكي]/u, 'ar'], [/[پچژگیک]/u, 'fa ur'], [/[ےہٹڈڑںۂ]/u, 'ur'], [/ळ/u, 'mr'],
];

/** Endings and letters in a row that only some languages have. One alone isn't enough: "update" ends like an Italian word. */
const PARTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:ing|ght|ness|ful)$|^th|^wh/u, 'en'], [/(?:ung|ungen|keit|heit|lich|liche|lichen|isch|ische)$/u, 'de'], [/sch|^ge.{3,}(?:t|en)$/u, 'de nl'],
  [/ij/u, 'nl'], [/oe|aar$|heid$/u, 'nl af'], [/aa/u, 'nl af fi et'], [/(?:eau|eux|eaux|oir|ée|ées|és)$/u, 'fr'], [/ment$/u, 'fr ca'], [/^qu/u, 'fr es pt ca'],
  [/(?:ción|ciones)$/u, 'es gl'], [/(?:ado|ada|ados|adas|ido|ida|idos|idas)$/u, 'es pt gl'], [/(?:ção|ções|ões|dade)$|lh/u, 'pt'],
  [/(?:zione|zioni|tà|aggio|ato|ati|ate)$|gli|cch/u, 'it'], [/cz|rz|(?:nie|ych)$/u, 'pl'], [/sz/u, 'pl hu'], [/(?:nak|nek|ban|ből|ból)$/u, 'hu'],
  [/(?:ssa|ssä|lla|llä|sta|stä|lta|ltä|minen)$|yy/u, 'fi'], [/ää|kk|uu/u, 'fi et'], [/(?:lar|ler|yor|iyor|niz|nız)$/u, 'tr az'],
  [/^(?:mem|men|ber|ter|pem|pen).{3,}|(?:kan|nya)$/u, 'id ms'], [/(?:ning|ningen|ande|ade)$/u, 'sv nb da'], [/^(?:ina|una|kuna|nina|ime|nime).{3,}a$/u, 'sw'],
  [/(?:ului|ește|esc|ului)$/u, 'ro'], [/(?:ият|ата|ето|ите)$/u, 'bg mk'],
];

/** Written nearly alike, so a list of words can't tell them apart: the one a person uses is taken for the other. */
const NEARLY_ALIKE: Readonly<Record<string, readonly string[]>> = { hr: ['bs', 'sr'] };

/** What is looked at of a long text. */
const MAX_LOOKED_AT = 4_000;
/** From this share of letters on, Chinese or Russian with English names in it is Chinese or Russian. */
const OTHER_SCRIPT_SHARE = 0.2;
/** A language the person uses is taken when the text speaks for it nearly as much as for the first one. */
const NEARLY = 0.75;
/** Less than half a word that only one language has says nothing. */
const LEAST = 0.5;
const SHORT = 12;

/** Among them are names of files and programs, addresses, numbers and abbreviations: the same in every language. */
const PROGRAM_WORD_RE = /[\p{Script=Latin}\d._:/\\@#+-]+/gu;
const QUOTE_RE = /["“”„«‹][^"“”„«»‹›]{3,}["“”»›]/gu;
const SCRIPT_COUNTERS = [...Object.keys(SCRIPT_LANGUAGES), ...Object.keys(WORDS)].map((script) => [script, new RegExp(`\\p{Script=${script}}`, 'gu')] as const);

interface Signs {
  readonly words: ReadonlyMap<string, readonly string[]>;
  readonly parts: ReadonlyArray<readonly [RegExp, readonly string[], number]>;
}

let signsOfScript: ReadonlyMap<string, Signs> | undefined;

function signs(): ReadonlyMap<string, Signs> {
  if (signsOfScript) return signsOfScript;
  signsOfScript = new Map(Object.entries(WORDS).map(([script, languages]) => {
    const words = new Map<string, string[]>();
    for (const [language, list] of Object.entries(languages)) {
      for (const word of new Set(list.split(' '))) {
        const known = words.get(word);
        if (known) known.push(language);
        else words.set(word, [language]);
      }
    }
    const parts = [[LETTERS, 1], [PARTS, 0.4]] as const;
    return [script, {
      words,
      parts: parts.flatMap(([list, weight]) => list.map(([part, names]) => [part, names.split(' ').filter((name) => name in languages), weight] as const))
        .filter(([, names]) => names.length > 0),
    }] as const;
  }));
  return signsOfScript;
}

/** The script a text is written in. English names and program words in it don't make it English. */
function scriptOf(text: string): string | undefined {
  let latin = 0;
  let others = 0;
  let most: readonly [string, number] | undefined;
  let hasKana = false;
  for (const [script, counter] of SCRIPT_COUNTERS) {
    const count = text.match(counter)?.length ?? 0;
    if (count === 0) continue;
    if (script === 'Latin') {
      latin = count;
      continue;
    }
    others += count;
    hasKana ||= script === 'Hiragana' || script === 'Katakana';
    if (!most || count > most[1]) most = [script, count];
  }
  if (!most || others / (latin + others) < OTHER_SCRIPT_SHARE) return latin > 0 ? 'Latin' : undefined;
  return most[0] === 'Han' && hasKana ? 'Hiragana' : most[0];
}

function languageOf(text: string, used: readonly string[]): string | undefined {
  const script = scriptOf(text);
  if (!script) return undefined;
  const known = signs().get(script);
  // One or two Japanese words can be without any of the other letters
  if (script === 'Han' && used.includes('ja') && !used.includes('zh') && text.length < SHORT) return 'ja';
  if (!known) return SCRIPT_LANGUAGES[script];
  const scores = new Map<string, number>();
  const count = (languages: readonly string[], weight: number): void => {
    for (const language of languages) scores.set(language, (scores.get(language) ?? 0) + weight / languages.length);
  };
  for (const word of text.toLowerCase().split(/[^\p{L}\p{M}·]+/u)) {
    if (!word) continue;
    count(known.words.get(word) ?? [], 1);
    for (const [part, languages, weight] of known.parts) if (part.test(word)) count(languages, weight);
  }
  const best = [...scores].sort((a, b) => b[1] - a[1])[0];
  if (!best || best[1] < LEAST) {
    // No English voice can read Cyrillic, Arabic or Devanagari letters
    const languages = Object.keys(WORDS[script] ?? {});
    return script === 'Latin' ? undefined : used.find((language) => languages.includes(language)) ?? languages[0];
  }
  const alike = NEARLY_ALIKE[best[0]];
  return used.find((language) => (scores.get(language) ?? 0) >= best[1] * NEARLY || alike?.includes(language)) ?? best[0];
}

/**
 * The language of a text in two or three letters, or nothing when the text doesn't tell. `used` are the languages the
 * person uses: between two that are nearly as likely, one of those is taken.
 */
function textLanguage(text: string, used: readonly string[] = []): string | undefined {
  const plain = text.slice(0, MAX_LOOKED_AT).normalize('NFC')
    .replace(PROGRAM_WORD_RE, (word) => (/[\d_/\\@#+]|\p{L}[.:]\p{L}|\p{Ll}\p{Lu}|^\p{Lu}{2,5}[.:]*$/u.test(word) ? ' ' : word));
  return languageOf(plain.replace(QUOTE_RE, ' '), used) ?? languageOf(plain, used);
}

/** So long a sentence tells its language by itself, whatever stands around it. */
const TELLING_CHARS = 60;

export interface SpokenLanguage {
  /** With a country: "de-AT". */
  readonly tag: string;
  /** The text doesn't tell its language ("OK"): this is one of the person's. */
  readonly isAssumed: boolean;
}

/** "de" of "de-AT". */
export function languageOfTag(tag: string): string {
  return tag.split('-', 1)[0]!;
}

/** "Persian" for "fa-IR". */
export function languageName(tag: string): string {
  return new Intl.DisplayNames(['en'], { type: 'language' }).of(languageOfTag(tag)) ?? tag;
}

/**
 * The language to speak a piece of a message in. `message` is what is spoken up to the end of the piece, so that the voice
 * doesn't change with every short sentence. `ofPerson` are the languages the person uses, first the chosen one: they give
 * the country, and the language when the text doesn't tell.
 */
export function spokenLanguage(text: string, message: string, ofPerson: readonly string[]): SpokenLanguage {
  const used = ofPerson.map(languageOfTag);
  // What `spokenText` puts in place of code says nothing about the message
  const read = (part: string, known: readonly string[]): string | undefined => textLanguage(part.replace(/\((?:code|key) omitted\)/g, ' '), known);
  const ofMessage = read(message, used);
  const ofText = message === text ? ofMessage : read(text, ofMessage ? [ofMessage, ...used] : used);
  const isTelling = ofText !== undefined && (text.length >= TELLING_CHARS || !(ofText in WORDS['Latin']!));
  const language = isTelling ? ofText : ofMessage ?? ofText;
  if (!language) return { tag: ofPerson[0] ?? 'en-US', isAssumed: true };
  return { tag: ofPerson.find((tag) => languageOfTag(tag) === language) ?? speechLanguage(language) ?? 'en-US', isAssumed: false };
}

/** Languages so near to each other that a voice of the second one reads the first one well. */
const READ_BY: Readonly<Record<string, string>> = { bs: 'hr', xh: 'zu' };

/** The voice for a language: one of its country, else of the language, else of the one next to it. `tagOf` gives the language of a voice. */
export function voiceForLanguage<T>(voices: readonly T[], tagOf: (voice: T) => string | undefined, tag: string): T | undefined {
  const languages = voices.map(tagOf);
  const next = READ_BY[languageOfTag(tag)];
  const of = (language: string): number => languages.findIndex((known) => known !== undefined && languageOfTag(known) === language);
  const found = [languages.indexOf(tag), of(languageOfTag(tag)), next ? of(next) : -1].find((at) => at >= 0);
  return found === undefined ? undefined : voices[found];
}
