/** How shops thank for an order, or say that it was refused, in German, French, Spanish, Italian, Dutch and Portuguese. */

interface Wording {
  /** Of the order itself, so it also counts beside what happens in some case. */
  readonly thanks: readonly string[];
  /** These, and those that are refused, count only in a sentence that doesn't say "if" or "once". */
  readonly ordered: readonly string[];
  readonly refused: readonly string[];
  /** The buyer's bank asks for something, or the order isn't through yet. */
  readonly open: readonly string[];
  readonly onlyPerhaps: string;
}

/** The beginning of a line or a sentence, before which there can be a mark such as a cross. */
const START = '^[^\\p{L}\\d]*';
/** The end of a heading, after which there can be the name of the shop. */
const END = '[^\\S\\n]*(?:$|[^\\p{L}\\s…])';

const WORDINGS: readonly Wording[] = [
  {
    thanks: [
      'dank(?:e|en)?\\s+(?:(?:ihnen|dir|euch)\\s+)?(?:(?:sehr|ganz)\\s+)?(?:(?:herzlich|vielmals)\\s+)?für\\s+(?:ihren?|deinen?|euren?|die|den)\\s+(?:online-?\\s?)?(?:bestellung|einkauf|kauf|auftrag)',
    ],
    ordered: [
      '(?:ihre|deine|eure)\\s+bestellung\\s+(?:wurde|ist|war)\\s+(?:(?:bei\\s+uns|jetzt)\\s+)*(?:erfolgreich|aufgegeben|bestätigt|eingegangen|übermittelt|abgeschlossen|angenommen)',
      'haben\\s+(?:ihre|deine|eure)\\s+bestellung\\s+(?:(?:erfolgreich|dankend)\\s+)?(?:erhalten|bekommen|angenommen)',
      `${START}bestellung\\s+(?:erfolgreich(?:\\s+(?:aufgegeben|abgeschlossen|übermittelt))?|bestätigt|eingegangen|aufgegeben|abgeschlossen|erhalten)${END}`,
    ],
    refused: [
      '(?:ihre|deine|eure|diese|die)\\s+(?:\\p{L}*zahlung|\\p{L}*karte|transaktion|bestellung|abbuchung)\\s+(?:wurde|ist|war|konnte)\\s+(?:(?:leider|von\\s+\\p{L}+\\s+\\p{L}+)\\s+)*(?:abgelehnt|zurückgewiesen|fehlgeschlagen|gescheitert|nicht\\s+(?:erfolgreich|möglich|akzeptiert|angenommen|autorisiert|genehmigt|belastet|durchgeführt|ausgeführt|abgeschlossen|verarbeitet|bearbeitet|aufgegeben))',
      '(?:konnten|können)\\s+(?:leider\\s+)?(?:ihre|deine|eure|die)\\s+(?:\\p{L}*zahlung|\\p{L}*karte|transaktion|bestellung)\\s+(?:leider\\s+)?nicht\\s+(?:verarbeiten|bearbeiten|durchführen|ausführen|abschlie(?:ß|ss)en|belasten|annehmen|akzeptieren|autorisieren|aufnehmen)',
      `${START}(?:\\p{L}*zahlung|\\p{L}*karte|transaktion|bestellung)\\s+(?:abgelehnt|zurückgewiesen|fehlgeschlagen|gescheitert|nicht\\s+(?:erfolgreich|möglich|akzeptiert|autorisiert|durchgeführt|abgeschlossen))`,
    ],
    open: [
      '(?:(?:sicherheits|verifizierungs|prüf|sms|einmal)-?(?:code|passwort|kennwort)|(?:sms-?|mobile\\s?)?tan|\\p{L}+stelligen?\\s+(?:code|pin)|code\\s+(?:von\\s+)?(?:ihrer|deiner)\\s+bank|bestätigungscode\\s+ein(?:geben)?)',
      '(?:bestätig|freigeb|freigab|autorisier)\\p{L}*[^\\n]*bank\\p{L}*|bank\\p{L}*[^\\n]*(?:bestätig|freigeb|freizugeb|autorisier)\\p{L}*',
      '(?:bestellung|zahlung|kauf|einkauf)[^\\n]*\\bnicht\\s+(?:\\p{L}+\\s+)?(?:bestätigt|abgeschlossen|aufgegeben|eingegangen|bezahlt|erfolgt)',
    ],
    onlyPerhaps: 'wenn|falls|sofern|sobald|bevor|nachdem|sollten?',
  },
  {
    thanks: [
      '(?:merci|remercions)\\s+(?:(?:beaucoup|bien|infiniment)\\s+)?(?:pour|de)\\s+(?:votre|ta|ton|la|cette)\\s+(?:commande|achat)',
    ],
    ordered: [
      '(?:votre|ta)\\s+commande\\s+(?:est|a)\\s+(?:(?:bien|été)\\s+)*(?:confirmée|enregistrée|validée|reçue|passée|acceptée|prise\\s+en\\s+compte)',
      'avons\\s+(?:bien\\s+)?reçu\\s+(?:votre|ta)\\s+commande',
      `${START}commande\\s+(?:confirmée|enregistrée|validée|reçue|passée|acceptée)${END}`,
    ],
    refused: [
      '(?:votre|ton|ta|le|la|cette|ce)\\s+(?:paiement|carte(?:\\s+(?:bancaire|de\\s+crédit))?|transaction|commande|achat)\\s+(?:(?:a|est)\\s+(?:malheureusement\\s+)?(?:été\\s+)?(?:refusée?|rejetée?|déclinée?|échoué)|n\'(?:a|est)\\s+(?:malheureusement\\s+)?pas\\s+(?:(?:pu\\s+)?(?:être\\s+|été\\s+)?(?:traitée?|acceptée?|validée?|finalisée?|autorisée?|effectuée?|enregistrée?|passée?|débitée?)|abouti|réussi))',
      'n\'avons\\s+(?:malheureusement\\s+)?pas\\s+pu\\s+(?:traiter|débiter|valider|finaliser|enregistrer|accepter|effectuer)\\s+(?:votre|ton|ta|le|la)\\s+(?:paiement|carte|transaction|commande|achat)',
      `${START}(?:paiement|carte(?:\\s+bancaire)?|transaction|commande)\\s+(?:refusée?|rejetée?|échouée?|déclinée?|non\\s+(?:aboutie?|autorisée?|acceptée?))`,
      `${START}échec\\s+(?:du|de\\s+la|de\\s+votre)\\s+(?:paiement|transaction|commande)`,
    ],
    open: [
      'code\\s+(?:de\\s+(?:vérification|sécurité)|sms|reçu|à\\s+[\\p{L}\\d]+\\s+chiffres|unique|(?:que\\s+)?(?:de\\s+)?votre\\s+banque)|mot\\s+de\\s+passe\\s+à\\s+usage\\s+unique|(?:saisi|entre|indique)\\p{L}*\\s[^\\n]*code\\s+de\\s+confirmation',
      '(?:confirme|valide|autorise|approuve)\\p{L}*\\s[^\\n]*(?:banque|bancaire)',
      '(?:commande|paiement|achat)\\s+n\'(?:est|a)\\s+(?:toujours\\s+)?pas\\s+(?:(?:encore|été|encore\\s+été)\\s+)?(?:confirmée?|validée?|finalisée?|terminée?|passée?|payée?|reçue?)',
    ],
    onlyPerhaps: 'si|s\'il|lorsque?|quand|dès|avant|après|une\\s+fois|en\\s+cas|au\\s+cas',
  },
  {
    thanks: [
      'gracias\\s+por\\s+(?:(?:realizar|hacer|completar)\\s+)?(?:tu|su|vuestra|vuestro|la|el)\\s+(?:compra|pedido|orden)',
    ],
    ordered: [
      '(?:tu|su|vuestro)\\s+(?:pedido|orden|compra)\\s+(?:ha\\s+sido|se\\s+ha|fue|está)\\s+(?:(?:correctamente|ya)\\s+)?(?:confirmad[oa]|recibid[oa]|realizad[oa]|completad[oa]|registrad[oa]|procesad[oa])',
      '(?:hemos\\s+recibido|recibimos)\\s+(?:correctamente\\s+)?(?:tu|su|vuestro)\\s+(?:pedido|orden|compra)',
      `${START}(?:pedido|compra|orden)\\s+(?:confirmad[oa]|recibid[oa]|realizad[oa]|completad[oa])(?:\\s+con\\s+éxito|\\s+correctamente)?${END}`,
    ],
    refused: [
      '(?:tu|su|vuestro|el|la|este|esta)\\s+(?:pago|tarjeta(?:\\s+de\\s+(?:crédito|débito))?|transacción|operación|pedido|compra)\\s+(?:(?:ha\\s+sido|fue|está)\\s+(?:rechazad[oa]|denegad[oa]|declinad[oa])|ha\\s+fallado|falló|no\\s+(?:ha\\s+sido|fue|se\\s+ha|se\\s+ha\\s+podido|ha\\s+podido|se\\s+pudo|pudo)\\s+(?:ser\\s+)?(?:aceptad[oa]|autorizad[oa]|aprobad[oa]|procesad[oa]|completad[oa]|realizad[oa]|procesar|completar|realizar|autorizar|aceptar|tramitar))',
      'no\\s+(?:se\\s+ha\\s+podido|se\\s+pudo|hemos\\s+podido|pudimos|ha\\s+sido\\s+posible|fue\\s+posible)\\s+(?:procesar|completar|realizar|tramitar|cobrar|autorizar|aceptar)\\s+(?:tu|su|el|la)\\s+(?:pago|tarjeta|transacción|operación|pedido|compra)',
      '(?:se\\s+ha|han|hemos)\\s+(?:rechazado|denegado)\\s+(?:tu|su|el|la)\\s+(?:pago|tarjeta|transacción|operación|compra)',
      `${START}(?:pago|tarjeta|transacción|operación|compra|pedido)\\s+(?:rechazad[oa]|denegad[oa]|declinad[oa]|fallid[oa]|no\\s+(?:completad[oa]|autorizad[oa]|aceptad[oa]|procesad[oa]|realizad[oa]))`,
    ],
    open: [
      'código\\s+(?:de\\s+(?:verificación|seguridad|[\\p{L}\\d]+\\s+(?:dígitos|cifras)|(?:tu|su)\\s+banco)|sms|que\\s+(?:te|le)\\s+(?:ha|hemos))|(?:contraseña|clave|código)\\s+de\\s+un\\s+solo\\s+uso|(?:introdu|ingres|escrib)\\p{L}*\\s[^\\n]*código\\s+de\\s+confirmación',
      '(?:confirm|autori|aprueb|aprob)\\p{L}*\\s[^\\n]*(?:banco|bancaria)',
      '(?:pedido|pago|compra|orden)[^\\n]*(?<!\\p{L})no\\s+(?:(?:está|ha\\s+sido|se\\s+ha)\\s+)?(?:confirmad[oa]|completad[oa]|finalizad[oa]|realizad[oa]|pagad[oa]|recibid[oa])|(?:aún|todavía)\\s+no[^\\n]*(?:pedido|pago|compra|orden)',
    ],
    onlyPerhaps: 'si|cuando|en\\s+cuanto|una\\s+vez|antes|después|tras|en\\s+caso|mientras',
  },
  {
    thanks: [
      'grazie\\s+(?:(?:mille|tante|infinite)\\s+)?per\\s+(?:(?:il|la)\\s+(?:(?:tuo|suo|vostro|tua|sua)\\s+)?|l\')(?:ordine|acquisto)',
      'grazie\\s+(?:(?:mille|tante)\\s+)?per\\s+aver\\s+(?:ordinato|acquistato)',
    ],
    ordered: [
      '(?:il\\s+(?:tuo|suo|vostro)\\s+|l\')(?:ordine|acquisto)\\s+(?:è\\s+stato|è)\\s+(?:(?:correttamente|già)\\s+)?(?:confermato|ricevuto|effettuato|completato|registrato|inviato)',
      'abbiamo\\s+ricevuto\\s+il\\s+(?:tuo|suo|vostro)\\s+ordine',
      `${START}(?:ordine|acquisto)\\s+(?:confermato|ricevuto|effettuato|completato)(?:\\s+con\\s+successo)?${END}`,
    ],
    refused: [
      '(?:(?:il|la)\\s+(?:(?:tuo|suo|tua|sua)\\s+)?|quest[oa]\\s+|l\')(?:pagamento|carta(?:\\s+di\\s+(?:credito|debito))?|transazione|operazione|ordine|acquisto)\\s+(?:(?:è\\s+stat[oa]|è|ha)\\s+(?:purtroppo\\s+)?(?:rifiutat[oa]|respint[oa]|negat[oa]|declinat[oa]|fallit[oa])|non\\s+(?:è\\s+stat[oa]|è)\\s+(?:accettat[oa]|autorizzat[oa]|approvat[oa]|elaborat[oa]|completat[oa]|effettuat[oa]|riuscit[oa]|andat[oa]\\s+a\\s+buon\\s+fine))',
      'non\\s+(?:è\\s+stato\\s+possibile|siamo\\s+riusciti\\s+ad?)\\s+(?:elaborare|completare|effettuare|addebitare|autorizzare|accettare)\\s+(?:(?:il|la)\\s+(?:(?:tuo|suo|tua|sua)\\s+)?|l\')(?:pagamento|carta|transazione|operazione|ordine|acquisto)',
      `${START}(?:pagamento|carta|transazione|operazione|ordine)\\s+(?:rifiutat[oa]|respint[oa]|negat[oa]|fallit[oa]|non\\s+(?:riuscit[oa]|autorizzat[oa]|accettat[oa]|completat[oa]|andat[oa]\\s+a\\s+buon\\s+fine))`,
    ],
    open: [
      'codice\\s+(?:di\\s+(?:verifica|sicurezza)|otp|sms|monouso|a\\s+[\\p{L}\\d]+\\s+cifre|(?:inviato\\s+)?dalla\\s+(?:tua|sua)\\s+banca)|password\\s+monouso|(?:inseri|digit)\\p{L}*\\s[^\\n]*codice\\s+di\\s+conferma',
      '(?:conferm|autorizz|approv)\\p{L}*\\s[^\\n]*(?:banca|bancaria)',
      '(?:ordine|pagamento|acquisto)\\s+non\\s+(?:è|risulta)\\s+(?:(?:ancora|stato|ancora\\s+stato|stato\\s+ancora)\\s+)?(?:confermato|completato|effettuato|pagato|ricevuto)',
    ],
    onlyPerhaps: 'se|quando|appena|una\\s+volta|prima|dopo|qualora|in\\s+caso',
  },
  {
    thanks: [
      '(?:bedankt|dank(?:\\s+(?:je|u|jullie))?(?:\\s*wel)?|dankjewel|dankuwel)\\s+voor\\s+(?:je|jouw|uw|jullie|de|het|deze)\\s+(?:bestelling|aankoop|order)',
    ],
    ordered: [
      '(?:je|jouw|uw)\\s+(?:bestelling|order)\\s+(?:is|werd)\\s+(?:(?:succesvol|goed|met\\s+succes)\\s+)?(?:geplaatst|ontvangen|bevestigd|gelukt|voltooid)',
      'hebben\\s+(?:je|jouw|uw)\\s+(?:bestelling|order)\\s+(?:(?:goed|in\\s+goede\\s+orde)\\s+)?ontvangen',
      `${START}(?:bestelling|order)\\s+(?:geplaatst|ontvangen|bevestigd|gelukt|voltooid)${END}`,
    ],
    refused: [
      '(?:je|jouw|uw|de|deze)\\s+(?:betaling|kaart|creditcard|betaalkaart|transactie|bestelling|aankoop)\\s+(?:is|werd|kon)\\s+(?:(?:helaas|door\\s+\\p{L}+\\s+\\p{L}+)\\s+)*(?:geweigerd|afgewezen|mislukt|niet\\s+(?:gelukt|geslaagd|geaccepteerd|goedgekeurd|verwerkt|voltooid|geplaatst|worden\\s+(?:verwerkt|voltooid|geplaatst|uitgevoerd|afgerond|geaccepteerd)))',
      'konden\\s+(?:helaas\\s+)?(?:je|jouw|uw|de)\\s+(?:betaling|kaart|creditcard|transactie|bestelling|aankoop)\\s+(?:helaas\\s+)?niet\\s+(?:verwerken|voltooien|plaatsen|uitvoeren|afronden|accepteren)',
      `${START}(?:betaling|kaart|creditcard|transactie|bestelling)\\s+(?:geweigerd|afgewezen|mislukt|niet\\s+(?:gelukt|geslaagd|geaccepteerd|voltooid))`,
    ],
    open: [
      '(?:verificatie|beveiligings|sms-?|eenmalige\\s+)code|eenmalig\\s+wachtwoord|[\\p{L}\\d-]+cijferige\\s+code|code\\s+van\\s+(?:je|uw)\\s+bank|(?:vul|voer|typ)\\p{L}*\\s[^\\n]*bevestigingscode',
      '(?:bevestig|keur|autoriseer)\\p{L}*\\s[^\\n]*bank\\p{L}*',
      '(?:bestelling|betaling|aankoop)\\s+is\\s+(?:nog\\s+)?niet\\s+(?:bevestigd|voltooid|afgerond|geplaatst|betaald|ontvangen)',
    ],
    onlyPerhaps: 'als|indien|wanneer|zodra|voor?dat|nadat|mocht|na',
  },
  {
    thanks: [
      'obrigad[oa]\\s+(?:por\\s+(?:(?:fazer|realizar)\\s+)?|pel[oa]\\s+)(?:[oa]\\s+)?(?:(?:seu|sua|teu|tua)\\s+)?(?:compra|pedido|encomenda)',
      'agradecemos\\s+(?:(?:[oa]|pel[oa])\\s+)?(?:seu|sua|teu|tua)\\s+(?:compra|pedido|encomenda)',
    ],
    ordered: [
      '(?:seu|sua|teu|tua)\\s+(?:pedido|encomenda|compra)\\s+(?:foi|está)\\s+(?:confirmad[oa]|recebid[oa]|realizad[oa]|efetuad[oa]|concluíd[oa]|registr?ad[oa])',
      'recebemos\\s+(?:[oa]\\s+)?(?:seu|sua|teu|tua)\\s+(?:pedido|encomenda)',
      `${START}(?:pedido|encomenda|compra)\\s+(?:confirmad[oa]|recebid[oa]|realizad[oa]|efetuad[oa]|concluíd[oa])(?:\\s+com\\s+sucesso)?${END}`,
    ],
    refused: [
      '(?:[oa]\\s+(?:(?:seu|sua|teu|tua)\\s+)?|(?:seu|sua|teu|tua|este|esta)\\s+)(?:pagamento|cartão(?:\\s+de\\s+(?:crédito|débito))?|transação|pedido|encomenda|compra)\\s+(?:(?:foi|está)\\s+(?:infelizmente\\s+)?(?:recusad[oa]|rejeitad[oa]|negad[oa])|falhou|não\\s+(?:foi|pôde\\s+ser)\\s+(?:aceit[aeo]|aprovad[oa]|autorizad[oa]|processad[oa]|concluíd[oa]|efetuad[oa]|realizad[oa]|finalizad[oa]))',
      'não\\s+(?:foi\\s+possível|conseguimos|pudemos)\\s+(?:processar|concluir|finalizar|efetuar|realizar|cobrar|autorizar)\\s+(?:[oa]\\s+)?(?:(?:seu|sua|teu|tua)\\s+)?(?:pagamento|cartão|transação|pedido|encomenda|compra)',
      `${START}(?:pagamento|cartão|transação|compra|pedido)\\s+(?:recusad[oa]|rejeitad[oa]|negad[oa]|falhou|falhad[oa]|não\\s+(?:aprovad[oa]|autorizad[oa]|aceit[aeo]|concluíd[oa]|realizad[oa]|processad[oa]))`,
      `${START}falha\\s+n[oa]\\s+(?:pagamento|transação|compra)`,
    ],
    open: [
      'código\\s+(?:de\\s+(?:verificação|segurança|[\\p{L}\\d]+\\s+dígitos)|sms|do\\s+(?:seu|teu)\\s+banco)|(?:senha|palavra-passe)\\s+(?:de\\s+(?:uso\\s+único|utilização\\s+única)|única)|(?:inser|insir|digit|introdu)\\p{L}*\\s[^\\n]*código\\s+de\\s+confirmação',
      '(?:confirm|autori|aprov)\\p{L}*\\s[^\\n]*(?:banco|bancári[oa])',
      '(?:pedido|pagamento|compra|encomenda)[^\\n]*(?<!\\p{L})não\\s+(?:(?:está|foi)\\s+)?(?:confirmad[oa]|concluíd[oa]|finalizad[oa]|realizad[oa]|pag[oa]|recebid[oa])|ainda\\s+não[^\\n]*(?:pedido|pagamento|compra|encomenda)',
    ],
    onlyPerhaps: 'se|quando|assim\\s+que|logo\\s+que|caso|antes|depois|após|uma\\s+vez|enquanto',
  },
];

/** Whole words: `\b` takes a letter with an accent for the end of one. */
const oneOf = (wordings: readonly string[]): RegExp => new RegExp(`(?<!\\p{L})(?:${wordings.join('|')})(?!\\p{L})`, 'mu');

/** What happens to orders and payments, and not what happened to this one. */
const IN_GENERAL_RE = oneOf(['bestellungen', 'zahlungen', 'commandes', 'paiements', 'pedidos', 'pagos', 'compras', 'ordini', 'pagamenti', 'acquisti', 'bestellingen', 'betalingen', 'encomendas', 'pagamentos']);

const LANGUAGES = WORDINGS.map(({ thanks, ordered, refused, open, onlyPerhaps }) => ({
  thanks: oneOf(thanks), ordered: oneOf(ordered), refused: oneOf(refused), open: oneOf(open), onlyPerhaps: oneOf([onlyPerhaps]),
}));

/**
 * What the sentences of a page, in small letters, say of this order in one of these languages. `answers` are those that can
 * say that it was taken.
 */
export function readInOtherLanguages(sentences: readonly string[], answers: readonly string[]): { readonly isThanking: boolean; readonly isRefused: boolean } {
  const read = LANGUAGES.map(({ thanks, ordered, refused, open, onlyPerhaps }) => {
    const isSaid = (by: RegExp, among: readonly string[]): boolean =>
      among.some((sentence) => by.test(sentence) && !onlyPerhaps.test(sentence) && !IN_GENERAL_RE.test(sentence));
    return {
      isThanking: (answers.some((sentence) => thanks.test(sentence)) || isSaid(ordered, answers)) && !sentences.some((sentence) => open.test(sentence)),
      isRefused: isSaid(refused, sentences),
    };
  });
  return { isThanking: read.some(({ isThanking }) => isThanking), isRefused: read.some(({ isRefused }) => isRefused) };
}
