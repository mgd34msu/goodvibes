/**
 * What checkouts in other languages than English call the total, a subtotal, a charge and a discount: those of the
 * countries whose money the European Central Bank has a rate for. They are small and without accents, and are looked for in
 * what `inPlainLetters` gives.
 */

const PLAIN: Readonly<Record<string, string>> = { 'ł': 'l', 'Ł': 'l', 'ø': 'o', 'Ø': 'o', 'đ': 'd', 'Đ': 'd', 'ð': 'd', 'Ð': 'd', 'æ': 'a', 'Æ': 'a', 'ı': 'i' };

/** The same text in small, plain letters, and with plain brackets and colons. Everything stays at its place. */
export function inPlainLetters(text: string): string {
  return text
    .replace(/[\u00C0-\u024F\u0370-\u03FF\u1E00-\u1EFF]/g, (letter) => PLAIN[letter] ?? letter.normalize('NFD')[0]!)
    .replace(/[（）：]/g, (sign) => String.fromCharCode(sign.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

/**
 * `spaced` are whole words: `*` stands for the rest of one, a space also for a hyphen. `joined` are those of languages that
 * write without spaces between words: there may be one where a space is.
 */
const patternOf = (spaced: string, joined?: string): string =>
  `(?:(?<![\\p{L}\\p{N}])(?:${spaced.replaceAll('*', '\\p{L}*').replaceAll(' ', '[\\s-]+')})(?!\\p{L})${joined === undefined ? '' : `|${joined.replaceAll(' ', '\\s?')}`})`;

/** Names of the total that need nothing after them. */
export const TOTAL_TO_PAY_PATTERN = patternOf(
  'gesamtsumme|gesamtbetrag|endsumme|endbetrag|endpreis|rechnungsbetrag|rechnungssumme|bestellsumme|zahlbetrag|zahlungsbetrag|zu zahlen|zu bezahlen'
    + '|montant total|montant a payer|total a payer|net a payer|a payer|total general|total de la commande|total commande|total ttc'
    + '|importe total|importe a pagar|total a pagar|a pagar|total del pedido|total pedido|total de la compra|monto total'
    + '|importo totale|importo da pagare|totale da pagare|da pagare|totale ordine|totale dell[\'\u2019]ordine|totale complessivo|totale generale|totale finale'
    + '|valor total|valor a pagar|total do pedido|total da encomenda|total da compra|total geral|montante total'
    + '|totaalbedrag|totaal te betalen|te betalen|totaal bestelling|eindtotaal|eindbedrag'
    + '|totalsumma|totalbelopp|slutsumma|ordersumma|att betala|totalsum|totalbelop|ordresum|a betale|til betaling|at betale|samlet belob|ordretotal'
    + '|loppusumma|kokonaissumma|maksettava yhteensa|heildarupphad|til greidslu'
    + '|do zaplaty|kwota calkowita|laczna kwota|wartosc zamowienia|suma zamowienia'
    + '|k uhrade|na uhradu|k zaplaceni|celkova cena|celkova castka|celkova suma'
    + '|vegosszeg|fizetendo|fizetendo osszeg|teljes osszeg'
    + '|total de plata|de plata|total comanda|total de achitat'
    + '|genel toplam|toplam tutar|odenecek tutar|odenecek toplam|toplam odenecek|siparis toplami'
    + '|γενικο συνολο|τελικο συνολο|συνολικο ποσο|πληρωτεο ποσο|πληρωτεο|συνολο παραγγελιας'
    + '|sveukupno|za placanje|ukupan iznos|za placilo|skupni znesek|koncni znesek'
    + '|total pembayaran|jumlah pembayaran|total bayar|total tagihan|total pesanan|jumlah keseluruhan|jumlah besar'
    + '|обща сума|крайна сума|за плащане|к оплате|сумма заказа|לתשלום',
  'お支払い? (?:合計|総額|金額|額)|ご?請求(?:合計|総額|金額|額)|総合計|合計金額|ご?注文合計'
    + '|应付(?:总额|金额|款)?|應付(?:總額|金額|款)?|实付(?:总额|金额|款)?|實付(?:總額|金額|款)?|订单总(?:额|计|价)|訂單總(?:額|計|價)|需付款'
    + '|결제 (?:예정 )?금액|총 주문 금액|총 합계'
    + '|ยอดชำระ|ยอดรวมทั้งหมด|ยอดที่ต้องชำระ|รวมทั้งสิ้น|ยอดสุทธิ',
);

/** Names of the total that also stand in other sentences, so an amount, a colon or the end of the line has to follow. */
export const TOTAL_LABEL_PATTERN = patternOf(
  'gesamt|summe|totale|totaal|totalt|summa|i alt|ialt|yhteensa|samtals|razem|suma|celkem|spolu|celkom|osszesen|toplam|συνολο|ukupno|skupaj|jumlah|общо|итого|всего|סך הכל|סה["״]כ',
  '合計|総計|総額|合计|总计|總計|总额|總額|합계|총액|총 금액',
);

/** Sums of the goods, from which a discount can still go off. */
export const SUM_OF_GOODS_PATTERN = patternOf(
  'zwischensumme|zwischentotal|warenwert|artikelsumme|summe der artikel'
    + '|sous total|total (?:des )?(?:articles?|produits)|total (?:de |dos |de los )?(?:productos|articulos|produtos|itens)|total parcial'
    + '|subtotale|totale (?:parziale|prodotti|articoli|merce)|subtotaal|totaal (?:artikelen|producten)'
    + '|delsumma|summa varor|totalt? varor|delsum|varesum|varer i alt|sum varer|valisumma|tuotteet yhteensa|millisamtala'
    + '|wartosc koszyka|wartosc produktow|suma czesciowa|suma produktow|razem produkty|mezisoucet|medzisucet|celkem za zbozi|cena zbozi'
    + '|reszosszeg|reszosszesen|termekek osszesen|total produse|ara toplam|urun* toplami'
    + '|υποσυνολο|μερικο συνολο|συνολο προιοντων|meduzbroj|medusuma|vmesna vsota|total (?:produk|barang)|междинна сума|подытог|סכום ביניים',
  '小計|商品(?:の|代金)?合計|小计|商品总(?:价|额)|商品總(?:價|額)|商品金额|商品金額|소계|상품 (?:금액|합계)|ยอดรวมสินค้า|รวมค่าสินค้า|ยอดรวมย่อย',
);

/** Other sums that aren't the total to pay: without the taxes, or only of the taxes, the charges or the savings. */
export const PART_OF_TOTAL_PATTERN = `${SUM_OF_GOODS_PATTERN}|${patternOf(
  'gesamtersparnis|total (?:ht|hors tax*|sans|remises?|economies?|livraison|parcial|sin iva|sem iva|net|netto)'
    + '|totale? (?:tva|iva|btw|ust|mwst|moms|mva|dph|vat|gst|kdv)(?! inc| ink)'
    + '|total (?:de )?(?:descuentos?|descontos?|ahorr*|envio|frete|impuestos)|totale (?:sconti|sconto|spedizione|imponibile)'
    + '|totaal (?:korting|btw|excl*|verzendkosten)|totalt? (?:rabatt?|exkl*|ekskl*)|suma rabatow'
    + '|celkem bez|spolu bez|celkom bez|netto osszesen|total (?:reducer*|fara)|toplam (?:indirim|urun)'
    + '|ukupno bez|skupaj brez|total (?:diskon|ongkos*|ongkir)|jumlah kecil',
  '送料合計|割引合計|値引合計|合計(?:点数|数量|ポイント)|税抜合計|할인 금액|총 배송비',
)}`;

/** Taxes, shipping and fees. */
export const CHARGE_PATTERN = patternOf(
  '*steuern?|mwst|ust|*versand*|liefer*|*porto|*gebuhr*|*zuschlag|*aufschlag|trinkgeld|zollabgaben|nachnahme*'
    + '|tva|taxes?|livraison|frais|pourboire|douane*|eco participation'
    + '|iva|impuestos?|envio|entrega|gastos|comision|recargo*|propina|aduana*'
    + '|spedizione|consegna|spese|impost[ae]|tasse?|commission[ei]|supplemento|mancia|dogana|contrassegno'
    + '|impostos?|frete|portes|taxas?|sobretaxa|gorjeta|alfandega|encargos?'
    + '|btw|verzend*|bezorg*|levering*|*kosten|toeslag|belasting*|fooi'
    + '|moms|mva|frakt*|fragt*|leverans*|*avgift*|*afgift*|*gebyr*|dricks|skatt*|drikkepenge|drikkepenger'
    + '|alv|toimitus*|postikulu*|*maksu|vsk|sending*|flutning*|gjald*'
    + '|podatek|dostaw*|wysylk*|przesylk*|oplat*|doplat*|prowizj*|napiwek'
    + '|dph|doprav*|postovne|dorucen*|poplat*|priplat*|dobirk*|spropitne'
    + '|afa|*szallit*|*koltseg*|*dij|felar|utanvet*|borravalo'
    + '|livrare|transport|expediere|comision*|ramburs|bacsis'
    + '|kdv|vergi*|kargo*|teslimat*|gonderim*|*ucreti|bahsis|gumruk'
    + '|φπα|φορο*|μεταφορικ*|αποστολ*|παραδοσ*|χρεωσ*|επιβαρυνσ*|αντικαταβολ*|φιλοδωρημα'
    + '|pdv|ddv|dostav*|postarin*|postnin*|naknad*|pristojb*|porez|davek'
    + '|ppn|pajak|ongkir|ongkos*|biaya|pengiriman|penghantaran|cukai|caj'
    + '|ддс|ндс|доставк*|такса|комисси*|налог*|сбор|משלוח|עמלה|מע["״]מ',
  '送料|配達|手数料|消費税|税額|代引|関税|サービス料|运费|運費|配送费|配送費|邮费|郵費|税费|稅費|税额|稅額|手续费|手續費|服务费|服務費|小费|小費|关税|關稅|배송비|배송료|택배비|수수료|부가세|부가가치세|세금|관세|봉사료|ค่าจัดส่ง|ค่าส่ง|ภาษี|ค่าธรรมเนียม',
);

export const DISCOUNT_PATTERN = patternOf(
  '*rabatt*|gutschein*|*nachlass|ermassigung|ersparnis|skonto|guthaben'
    + '|remises?|reductions?|rabais|code promo|economies?|carte cadeau'
    + '|descuentos?|cupon|ahorro|rebajas?|sconto|sconti|risparmi*|codice promo*|descontos?|cupom|cupao'
    + '|*korting*|cadeaubon|voordeel|besparing|besparelse|presentkort|gavekort|rabat*|alennus*|lahjakortti|afslattur'
    + '|znizk*|kupon*|slev*|zlav*|poukaz|kedvezmeny*|reducer*|indirim*|εκπτωσ*|κουπονι|popust*|diskon*|potongan|diskaun'
    + '|отстъпк*|скидк*|купон*|הנחה|קופון',
  '割引|値引|クーポン|ポイント利用|优惠|優惠|折扣|立减|立減|满减|滿減|红包|할인|쿠폰|적립금|ส่วนลด|คูปอง',
);

/** That money is taken, or taken again later. */
export const TAKEN_PATTERN = patternOf(
  'charge[sd]?|billed|duty|duties|customs|insurance|postage|levy|deposit|freight|recurring|renew*'
    + '|versicherung|anzahlung|abgebucht|berechnet|belastet|verlanger*|prelev*|debite*|renouvel*|assurance|acompte|cobr*|renov*|seguro|deposito'
    + '|addebit*|rinnov*|assicurazione|acconto|afgeschreven|verleng*|verzekering|aanbetaling|debiter*|fornya*|fornyes*|forsakring|forsikring'
    + '|veloit*|uusiut*|vakuutus|pobran*|obciaz*|odnow*|odnaw*|ubezpieczenie|zaliczka|strhn*|obnov*|pojisteni|poistenie|zaloha'
    + '|terhel*|megujul*|biztositas|eloleg|reinnoi*|asigurare|avans|yenilen*|tahsil*|sigorta|depozito|χρεων*|χρεωθ*|ανανεων*|ασφαλεια|προκαταβολη'
    + '|naplac*|naplat*|obnavlj*|osiguranje|zavarovanje|diperpanjang|ditagih|asuransi|спис*|продл*|страхов*|застрахов*|подновя*|חיוב|יחויב|ביטוח',
  '更新|課金|請求|引き落とし|保険料|前払|续订|續訂|续费|續費|扣款|扣费|扣費|保险费|保險費|订金|訂金|갱신|청구|보험료|보증금|ต่ออายุ|เรียกเก็บ|ค่าประกัน|มัดจำ',
);

export const FREE_PATTERN = patternOf(
  'free|gratis|waived|complimentary|on us|kostenlos*|kostenfrei*|frei|geschenkt|entfall*|gratuit*|offert|offerte?s?|regalad*|omaggio|brinde'
    + '|fri(?:tt|a)?|ilmai*|maksuton*|maksutta|okeypis|darmow*|za darmo|zdarma|zadarmo|bezplatn*|ingyen*|ucretsiz*|bedava|δωρεαν|besplatn*|brezplacn*'
    + '|bebas|безплатн*|бесплатн*|חינם',
  '無料|免费|免費|무료|ฟรี',
);

/** Words that say by themselves that a charge isn't taken. */
export const WITHOUT_CHARGE_PATTERN = patternOf(
  '*(?:kosten|gebuhren|porto|versand|fracht|fragt|frakt|moms|tax|duty)[\\s-]?(?:frei|free|fri|fritt|vrij)*|percuma',
  '免(?:运费?|運費?|邮费?|郵費?|配送费|配送費|手续费|手續費)|包邮|包郵|送料込み?|送料込|ส่งฟรี',
);

export const NONE_PATTERN = patternOf(
  'no|zero|never|keine?|aucun*|pas de|ningun*|nessun*|nenhum*|geen|ingen|inget|ei|brak|zadn*|ziadn*|nincs*|niciun*|nici un*|καμια|χωρις|nema|nobenih*|tanpa|без|нет|אין',
  '不收|不需',
);

/** What a customer orders, without the words for its total. */
export const PURCHASE_PATTERN = patternOf(
  'orders?|purchases?|spend|spending|carts?|baskets?|bestell*|*bestellwert|einkauf*|warenkorb*|warenwert|commandes?|achats?|panier'
    + '|pedidos?|compras?|gast[ae]|ordin[ei]|acquist*|encomendas?|bestelling*|aankop*|aankoop|kop|bestallning*|handla*|ordre*|kjop*|kob|bestilling*'
    + '|tilauks*|tilaus*|ostoks*|pontun*|kaup*|zamowien*|zakup*|objedn*|nakup*|rendeles*|vasarlas*|comenzi|comand*|cumparatur*|siparis*|alisveris*'
    + '|παραγγελι*|αγορ*|narudzb*|kupnj*|kupovin*|narocil*|pesanan|belanja*|pembelian|поръчк*|покупк*|заказ*|הזמנ*|קני*',
  'ご?注文|お買い?上げ|お買い?物|購入|ご利用|订单|訂單|消费满|消費滿|购物|購物|주문|구매|คำสั่งซื้อ|ซื้อ',
);

/** Before an amount from which on, or up to which, something holds. */
export const LIMIT_BEFORE_PATTERN = patternOf(
  'over|above|exceed(?:s|ing)?|more than|at least|under|below|less than|up to|until|(?:minimum|min\\.?)(?: (?:order|purchase|spend|cart|basket))?(?: (?:value|amount|total))?(?: (?:of|is))?'
    + '|uber|oberhalb|mehr als|mindestens|unter|unterhalb|weniger als|bis|bis zu|plus de|au dela de|au dessus de|superieur*(?: a)?|moins de|minimum de|minimum d.achat de'
    + '|mas de|superior*(?: a)?|menos de|inferior*(?: a)?|minim[oa] de|oltre|sopra|piu di|sotto|meno di|mais de|acima de|abaixo de'
    + '|boven|meer dan|onder|minder dan|minimaal|minst|mer an|mindre an|mindst|mere end|mindre end|mer enn|mindre enn|yli|vahintaan|alle|yfir|undir'
    + '|powyzej|ponad|ponizej|nad|pod|legalabb|peste|sub|minim|en az|ανω των|πανω απο|κατω των|κατω απο|τουλαχιστον'
    + '|iznad|preko|ispod|najmanje|di atas|di bawah|minimal|над|под|свыше|более|менее|минимум|מעל|מתחת ל?',
  '满|滿|超过|超過|低于|低於|เกิน|ครบ|ขั้นต่ำ|ต่ำกว่า',
);

/** Before an amount from which on something holds, or that a price begins with. */
export const FROM_PATTERN = patternOf('from|starting (?:at|from)|ab|des|a partir d[eao]|desde|vanaf|fran|fra|alkaen|od|dari|mulai|απο|от', 'ตั้งแต่');

/** Before an amount that something has to have, or that it has. */
export const OF_PATTERN = patternOf('of|for|von|fur|de|da|di|van|voor|af|til|do|για|на|за');

/** After an amount from which on, or up to which, something holds. */
export const LIMIT_AFTER_PATTERN = `(?:\\+(?!\\s*\\d)|&\\s*(?:up|above|over)(?!\\p{L})|${patternOf(
  'or more|or above|or over|or higher|and up|and above|and over|and more|oder mehr|und mehr|ou plus|et plus|o mas|y mas|o piu|ou mais|of meer|en meer'
    + '|eller mer|eller mere|och uppat|og over|tai enemman|lub wiecej|a vice|nebo vice|a viac|alebo viac|vagy tobb|felett*|folott*|alatt*|sau mai mult'
    + '|(?:ve )?(?:uzeri*|ustu*|alti*)|και ανω|ili vise|ali vec|ke atas|atau lebih|и повече|и более|или больше|и выше|ומעלה|או יותר',
  '以上|以下|未満|未满|未滿|超え?|及以上|이상|이하|미만|ขึ้นไป',
)})`;

/** A promise to pay for damage, whose highest amount is no price. */
export const PROTECTION_PATTERN = patternOf(
  'protect*|cover*|insur*|guarante*|warrant*|refund*|liabilit*|reimburs*|*versicher*|*schutz|geschutzt|abgesichert|garanti*|protege*|assur*|couv*'
    + '|proteccion|asegur*|cubiert*|cobertura|devolucion*|reembols*|protezione|protett*|copert*|copr*|rimbors*|protecao|protegid*|segur*'
    + '|bescherm*|verzeker*|gedekt|terugbeta*|forsakra*|forsikr*|beskytt*|skydd*|vakuut*|suoj*|ochron*|chronion*|ubezpiecz*|gwaran*|ochran*|chranen*|pojist*|zaruk*'
    + '|vedel*|biztosit*|garanci*|protej*|asigur*|sigorta*|koruma*|προστασ*|ασφαλ*|εγγυησ*|zastit*|zascit*|osigur*|zavarov*|jamstv*|perlindungan|dilindungi|asuransi|защит*|гаранти*|страхов*|הגנ*|ביטוח',
  '補償|保険|保証|保障|保险|保險|赔付|賠付|보장|보험|보상|คุ้มครอง|ประกัน',
);

export const UP_TO_PATTERN = patternOf(
  'up to|to a maximum of|maximum|bis|bis zu|maximal|jusqu.a|hasta|fino a|ate|tot|tot en met|upp till|opptil|op til|asti|saakka|allt ad|do|az do|pana la|ig|εως|μεχρι|hingga|sampai|до|עד',
  '最大|最高|最多|최대|สูงสุด',
);

/** What may stand between the name of a total and its amount: that the tax is in it. */
export const WITH_TAX_PATTERN = '(?:\\s+(?:(?:ink|inc|einschl)\\p{L}*\\.?\\s+(?:\\d+(?:[.,]\\d+)?\\s?%\\s+)?\\p{L}+\\.?|(?:iva|tva|btw|mwst|vat|tax|kdv)\\s+(?:inc|dah)\\p{L}*\\.?|ttc|s\\s+dph|z\\s+vat|cu\\s+tva))?';
