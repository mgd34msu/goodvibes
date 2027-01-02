/** A checkout often shows its steps one below the other, and the last one names an order that isn't there yet. */

const STEPS = [
  '(?:(?:shopping|your|my)\\s+)?(?:cart|bag|basket)|checkout(?:\\s+details)?|(?:(?:customer|contact|billing|shipping|delivery|payment|your)\\s+)?(?:details|information|address(?:es)?)',
  '(?:shipping|delivery|payment)(?:\\s+(?:methods?|options?))?|(?:shipping|delivery)\\s+(?:&|and)\\s+payment|(?:(?:order|your)\\s+)?(?:review|summary)|review\\s+(?:your\\s+)?order|(?:sign|log)\\s+in|account',
  '(?:(?:mein|ihr|dein)\\s+)?warenkorb|kasse|(?:(?:meine|ihre|deine|persönliche)\\s+)?(?:daten|adresse|adressdaten)|(?:rechnungs|liefer)adresse|versand(?:art)?|lieferung|zahlung(?:sart|sweise|smethode)?|(?:versand|lieferung|zahlung)\\s+(?:&|und)\\s+\\p{L}+|(?:bestell)?übersicht|prüfen(?:\\s+(?:&|und)\\s+bestellen)?|anmelden|anmeldung',
  '(?:(?:mon|votre)\\s+)?panier|caisse|(?:(?:vos|mes)\\s+)?(?:coordonnées|informations|adresses?)|(?:mode\\s+de\\s+)?(?:livraison|paiement)|récapitulatif|validation|identification|connexion',
  '(?:(?:mi|tu|su)\\s+)?(?:carrito|cesta)|caja|(?:(?:mis|tus|sus)\\s+)?datos(?:\\s+de\\s+\\p{L}+)?|dirección|envío|entrega|(?:método\\s+de\\s+)?pago|resumen|finalizar\\s+(?:la\\s+)?compra',
  'carrello|cassa|(?:(?:i\\s+)?(?:tuoi|suoi)\\s+)?dati|indirizzo|spedizione|consegna|(?:metodo\\s+di\\s+)?pagamento|riepilogo|accesso',
  'winkelwagen(?:tje)?|winkelmand(?:je)?|afrekenen|kassa|(?:(?:je|jouw|uw)\\s+)?gegevens|adres|verzending|bezorging|levering|betaling|betaalmethode|betalen|overzicht|inloggen',
  'carrinho|sacola|(?:(?:seus|os\\s+seus)\\s+)?dados|endereço|morada|envio|resumo|identificação',
];
const STEP_RE = new RegExp(`^[^\\p{L}]*(?:${STEPS.join('|')})[^\\p{L}]*$`, 'u');
/** Such as "Order complete". */
const LAST_STEP_RE = /^[^\p{L}]*(?:your\s+)?(?:order|purchase|bestellung|commande|pedido|compra|orden|ordine|acquisto|bestelling|encomenda)\s+\p{L}+[^\p{L}]*$/u;

/** The sentences of a page, in small letters, without the last step behind two others. */
export function withoutLastStep(sentences: readonly string[]): string[] {
  const named = sentences.filter((sentence) => /\p{L}/u.test(sentence));
  return named.filter((sentence, at) => !(LAST_STEP_RE.test(sentence) && [1, 2].every((back) => STEP_RE.test(named[at - back] ?? ''))));
}
