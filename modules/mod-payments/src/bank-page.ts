/** Reads what the bank of the buyer shows when it checks a payment. Its page is a stranger's, so it says nothing about the order. */
import { firstChars } from '@goodvibes/contracts';
import { extractMonetaryMinorValues, stripInvisibleFormatChars, type MinorUnits } from './money.ts';
import { PAID_RE } from './order-answer-page.ts';

/** What a bank asks for stands at the beginning of its page. */
const READ_CHARS = 20_000;

/** `asks`: it wants the buyer to confirm the payment. `done`: the buyer has. `gaveUp`: it doesn't wait for that any more. */
export type BankReading = 'asks' | 'done' | 'gaveUp';

const ABOUT_MONEY_RE =
  /\b(?:payments?|purchases?|transactions?|cards?|bank|merchant|3-?d\s*secure|zahlung\w*|kauf\w*|h[äa]ndler\w*|\w*karte|betrag|paiements?|achats?|commer[çc]ant|cartes?|banque|montant|pagos?|compras?|comercio|tarjeta|banco|importe|pagament[oi]|acquist[oi]|esercente|carta|banca|importo|cart[ãa]o|betaling\w*|aankoop|winkelier|\w*kaart|bedrag)\b|[$€£¥]\s?\d|\d\s?[$€£¥]/iu;

/** A word that asks for something, and what it asks for in the same sentence. */
const near = (first: string, second: string): RegExp => new RegExp(`(?<![\\p{L}\\d])(?:${first})(?![\\p{L}\\d])[^.!?\\n]{0,80}(?<![\\p{L}\\d])(?:${second})(?![\\p{L}\\d])`, 'iu');

const ASKS_RES: readonly RegExp[] = [
  // For a code or a password
  near('enter|type|provide|submit|input', '(?:pass)?codes?|password|pin|otp|digits'),
  near('gib|geben|gebe|trage|tragen|tippen', '\\p{L}*-?(?:code|tan|pin|passwort|kennwort)'),
  near('\\p{L}*-?(?:code|tan|pin|passwort|kennwort)', 'eingeben|ein'),
  near('entrez|entrer|saisissez|saisir|renseignez|indiquez', 'codes?|mot de passe'),
  near('introduzca|introduce|introducir|ingrese|ingresa|escriba|escribe', 'c[óo]digo|clave|contrase[ñn]a|pin'),
  near('inserisci|inserisca|inserire|digita|digiti|digitare', 'codice|password|pin'),
  near('voer|vul|toets|typ', '\\p{L}*-?code|wachtwoord'),
  near('insira|introduza|digite|escreva', 'c[óo]digo|senha|palavra-passe'),
  /(?<!\p{L})(?:one-time|verification|sms|security|confirmation)\s+(?:code|passcode|password|pin)(?!\p{L})/iu,
  /(?<!\p{L})(?:sms|einmal|best[äa]tigungs|sicherheits|freigabe|verificatie|bevestigings|beveiligings)-?(?:code|tan|passwort|kennwort)(?!\p{L})/iu,
  /(?<!\p{L})(?:code|c[óo]digo|codice)\s+(?:de|di|à)\s+(?:s[ée]curit[ée]|v[ée]rification|confirmation|usage\s+unique|seguridad|verificaci[óo]n|confirmaci[óo]n|sicurezza|verifica|conferma|seguran[çc]a|verifica[çc][ãa]o|confirma[çc][ãa]o)/iu,
  // To confirm it, in the bank's app or right there
  near('confirm|approve|authori[sz]e|authenticate|verify|validate', 'payment|purchase|transaction|order|app|identity|yourself|you'),
  near('open|use|check|in|with|through', '(?:bank(?:ing|[\'’]s)?|mobile)\\s+app'),
  near('best[äa]tigen|best[äa]tige|freigeben|gib|geben|autorisieren', '\\p{L}*(?:zahlung|kauf|transaktion|app)'),
  near('\\p{L}*(?:zahlung|kauf|transaktion|app)', 'best[äa]tigen|freigeben|autorisieren|frei'),
  near('confirmez|confirmer|validez|valider|autorisez|autoriser|approuvez|authentifiez|authentifier', 'paiement|achat|transaction|op[ée]ration|appli(?:cation)?|identit[ée]|vous'),
  near('confirme|confirma|confirmar|apruebe|aprueba|aprobar|autorice|autoriza|autorizar', 'pago|compra|operaci[óo]n|transacci[óo]n|aplicaci[óo]n|app|identidad'),
  near('conferma|confermi|confermare|autorizza|autorizzi|autorizzare|approva|approvare', 'pagamento|acquisto|operazione|transazione|app|identit[àa]'),
  near('bevestig|bevestigen|goedkeuren|keur', 'betaling|aankoop|transactie|\\p{L}*-?app'),
  near('confirme|confirmar|aprove|aprovar|autorize|autorizar', 'pagamento|compra|transa[çc][ãa]o|app|aplica[çc][ãa]o'),
];

/** A frame that offers a discount beside the order also speaks of codes and purchases. */
const OFFER_RE = /\d\s?%|(?<!\p{L})(?:discounts?|coupons?|promo\w*|vouchers?|newsletter|gutschein\w*|rabatt\w*|r[ée]duction|descuento|cup[óo]n|sconto|korting\w*|desconto|cupom)(?!\p{L})/iu;

const GAVE_UP_RE =
  /(?<!\p{L})(?:timed?\s*out|time\b[^.!?\n]{0,60}\b(?:is|has)\s+(?:up|over|run\s+out)|expired|(?:has\s+been|was|is)\s+(?:cancell?ed|declined|rejected|blocked)|too\s+many\s+(?:attempts|tries)|(?:authentication|verification|confirmation)\s+(?:has\s+)?failed|(?:could|can)\s*not\s+be\s+(?:confirmed|verified|authenticated|approved)|abgelaufen|abgebrochen|abgelehnt|fehlgeschlagen|gesperrt|zu\s+viele\s+versuche|expir[ée]e?|annul[ée]e?|refus[ée]e?|[ée]chou[ée]e?|caducad[oa]|expirad[oa]|cancelad[oa]|rechazad[oa]|fallid[oa]|scadut[oa]|annullat[oa]|rifiutat[oa]|fallit[oa]|recusad[oa]|verlopen|geannuleerd|geweigerd|mislukt)(?!\p{L})/iu;

const IS_CONFIRMED_RE = /(?<!\p{L})(?:confirmed|authori[sz]ed|authenticated|best[äa]tigt|freigegeben|confirm[ée]e?|valid[ée]e?|confirmad[oa]|autorizad[oa]|confermat[oa]|autorizzat[oa]|bevestigd|goedgekeurd|aprovad[oa])(?!\p{L})/iu;

/**
 * Reads it by its wording, in the languages shops are mostly in, and in any other one by the amount of the order: whoever
 * shows that after the order and isn't the shop asks about it. A page without a field to type into that says that the time is
 * up has given up, also when it still names what it had asked for.
 */
export function readBankPage(title: string, text: string, hasField: boolean, order: { readonly totalMinor: MinorUnits; readonly currency: string }): BankReading | null {
  const shown = stripInvisibleFormatChars(firstChars(`${title}\n${text}`, READ_CHARS)).replace(/[^\S\n]+/g, ' ');
  const hasGivenUp = GAVE_UP_RE.test(shown);
  if (hasGivenUp && !hasField) return 'gaveUp';
  const isOffer = OFFER_RE.test(shown);
  if (!isOffer && ABOUT_MONEY_RE.test(shown) && ASKS_RES.some((re) => re.test(shown))) return 'asks';
  if (hasGivenUp) return 'gaveUp';
  if (!hasField && (PAID_RE.test(shown) || IS_CONFIRMED_RE.test(shown))) return 'done';
  return !isOffer && extractMonetaryMinorValues(shown, order.currency).includes(order.totalMinor) ? 'asks' : null;
}
