import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { describeCardEntryRefusal, describeCardTransportRefusal, isLivePaymentOperation, canReconcilePaymentOperation, mayCrossWithCardDetails, paymentOperationDescription, type PaymentWindowView, type PaymentOperationView, type PaymentSecurityCodeRequestView } from '@goodvibes/engine/platform/platform/payments/browser';
import { cardEntryTransport } from '../../lib/insecure-origin';
import { CARD_INPUT_GUARDS, mayOfferCardEntryHere, WEBUI_CARD_ENTRY_SURFACE } from '../../lib/payments-cards';
import { client as platformClient, SAME_ADVANCE_APPROVAL_AGAIN } from '../../lib/goodvibes';
import { formatError, isDefiniteRefusal } from '../../lib/errors';
import { minorUnitsToMajorText } from '../../lib/money';
import { getClientLifetime, subscribeClientLifetime } from '../../lib/client-lifetime';
import { Button } from '../ui/Button';
import { Field, Input } from '../ui/Field';
import { useConfirm } from '../ui/ConfirmDialog';
import { SettingsBlock } from './dialog/parts';

const QUERY_KEY = ['payments', 'purchase-windows'] as const;

/** While a window waits for an answer or a checkout runs, its deadline matters. */
const ACTIVE_POLL_MS = 2_000;
/** Payments publish no live event, so a newly opened window still needs a slow look. */
const IDLE_POLL_MS = 30_000;

export interface PaymentWindowsProps {
  /** `currency`: payments.currency's live value, the currency an advance approval is given in. */
  readonly currency?: string;
  /** Overridable only so a test can drive the refusal path; never passed in app code. */
  readonly surface?: string;
}

/** The daemon owns amounts, deadlines and outcomes. This view sends only the
 * exact notice reference selected by an explicit owner click; it never retries. */
export function PaymentWindows({ currency = 'USD', surface = WEBUI_CARD_ENTRY_SURFACE }: PaymentWindowsProps) {
  const queryClient = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [finding, setFinding] = useState<{ operation: PaymentOperationView; outcome: 'purchased' | 'not-purchased' } | null>(null);
  const [inspected, setInspected] = useState(false);
  // The security code being typed, for one waiting purchase at a time; cleared once sent.
  const [code, setCode] = useState<{ windowId: string; value: string }>({ windowId: '', value: '' });
  const [advance, setAdvance] = useState({ merchantDomain: '', item: '', amount: '' });
  const confirm = useConfirm();
  const transportOk = mayCrossWithCardDetails(cardEntryTransport());
  const cardEntryOffered = mayOfferCardEntryHere(surface) && transportOk;
  const identity = useSyncExternalStore(subscribeClientLifetime, () => getClientLifetime().revision, () => 0);
  const windows = useQuery({ queryKey: [...QUERY_KEY, identity], queryFn: ({ signal }) => platformClient.operator.payments.purchase.status(signal),
    refetchInterval: (query) => {
      const data = query.state.data;
      const active = data !== undefined && (data.windows.length > 0 || data.securityCodes.length > 0
        || data.operations.some((operation) => isLivePaymentOperation(operation.state)));
      return active ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    },
    retry: false, gcTime: 0 });
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => subscribeClientLifetime(() => {
    // An aborted answer may already have been applied; say so rather than going silent.
    const interrupted = active.current !== null;
    active.current?.abort(); active.current = null;
    setPending(null); setFinding(null); setInspected(false); setCode({ windowId: '', value: '' });
    setMessage(interrupted ? 'The connection changed while a request was being sent, so whether the daemon applied it is unknown. Refresh the purchase status before answering again, and do not place another order.' : '');
  }), []);

  const answer = async (window: PaymentWindowView, action: 'approve' | 'deny' | 'cancel') => {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller;
    const selected = { purchaseId: window.purchaseId, windowId: window.windowId };
    setPending(window.windowId); setMessage('');
    try {
      const result = await platformClient.operator.payments.purchase[action](selected, controller.signal);
      if (controller.signal.aborted) return;
      setMessage(result.answer === 'approve' || result.answer === 'acknowledge'
        ? 'Answer accepted. The daemon will continue the checkout checks.'
        : 'Answer accepted. The pending purchase is being stopped.');
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage(`${formatError(error)} Refresh the purchase status before trying again.`);
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) {
        setPending(null);
        void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      }
    }
  };

  const stop = async (operation: PaymentOperationView) => {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller;
    setPending(operation.operationId); setMessage('');
    try {
      const result = await platformClient.operator.payments.purchase.stopOperation({ purchaseId: operation.purchaseId, operationId: operation.operationId }, controller.signal);
      if (controller.signal.aborted) return;
      setMessage(result.mayHaveSubmitted
        ? 'Stopping was requested after submission may have begun. Check final status and the merchant; this does not undo an order.'
        : 'Stopping was requested. Wait for final purchase status before taking further action.');
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage(`${formatError(error)} Refresh purchase status before trying again.`);
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) { setPending(null); void queryClient.invalidateQueries({ queryKey: QUERY_KEY }); }
    }
  };

  const supplyCode = async (request: PaymentSecurityCodeRequestView) => {
    const typed = code.windowId === request.windowId ? code.value.trim() : '';
    if (!cardEntryOffered || active.current || !/^\d{3,4}$/.test(typed)) return;
    const controller = new AbortController(); active.current = controller;
    setPending(request.windowId); setMessage('');
    // The code leaves this page once, in this request; it is not kept in the form.
    setCode({ windowId: '', value: '' });
    try {
      await platformClient.operator.payments.purchase.securityCode(request, typed, controller.signal);
      if (controller.signal.aborted) return;
      setMessage('Security code accepted; the purchase continues. Its outcome appears here.');
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage(`The security code was not accepted: ${formatError(error)} Refresh purchases; if the request is still open, type the code again.`);
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) { setPending(null); void queryClient.invalidateQueries({ queryKey: QUERY_KEY }); }
    }
  };

  const approveInAdvance = async () => {
    const requested = { merchantDomain: advance.merchantDomain.trim(), item: advance.item.trim(), amount: advance.amount.trim() };
    if (active.current || !requested.merchantDomain || !requested.item || !requested.amount) return;
    const ok = await confirm.ask({
      title: 'Approve this purchase in advance?',
      target: `${requested.item} from ${requested.merchantDomain}, at most ${requested.amount} ${currency}`,
      description: `A purchase matching these three, in ${currency}, begun in the next five minutes, needs no further answer up to this amount. The approval is used once; if the payment currency changes first, it no longer matches.`,
      confirmLabel: 'Approve',
    });
    if (!ok || active.current) return;
    const controller = new AbortController(); active.current = controller;
    setPending('advance'); setMessage('');
    try {
      const result = await platformClient.operator.payments.checkout.approve(requested, controller.signal);
      if (controller.signal.aborted) return;
      setMessage(`Approved in advance: ${result.item} from ${result.merchantDomain}, at most ${result.amount} ${currency}, until ${new Date(result.expiresAt).toLocaleString()}.`);
      setAdvance({ merchantDomain: '', item: '', amount: '' });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Only the daemon's own refusal means nothing was approved; a lost or unreadable
      // answer may have recorded one, which approving the same three again returns.
      // The facade's own unconfirmed-answer error already says so.
      const reason = formatError(error);
      if (isDefiniteRefusal(error)) setMessage(`Nothing was approved: ${reason}`);
      else if (reason.includes(SAME_ADVANCE_APPROVAL_AGAIN)) setMessage(`${reason} Refresh purchases to see it.`);
      else setMessage(`It may have been approved: ${reason}. ${SAME_ADVANCE_APPROVAL_AGAIN}; refresh purchases to see it.`);
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) { setPending(null); void queryClient.invalidateQueries({ queryKey: QUERY_KEY }); }
    }
  };

  const reconcile = async () => {
    if (active.current || !finding || !inspected) return;
    const selected = finding, controller = new AbortController(); active.current = controller;
    setPending(selected.operation.operationId); setMessage('');
    try {
      const result = await platformClient.operator.payments.purchase.reconcile(selected.operation, selected.outcome, controller.signal);
      if (controller.signal.aborted) return;
      setMessage(paymentOperationDescription(result)); setFinding(null); setInspected(false);
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage(`${formatError(error)} Do not place another order.`);
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) { setPending(null); void queryClient.invalidateQueries({ queryKey: ['payments'] }); }
    }
  };

  return <SettingsBlock title="Purchases" description="Track accepted checkouts and read the exact notice before answering. Approval needs a yes; an in-budget veto proceeds when its stated deadline passes without an objection. Answers and stopping require a paired owner connection.">
    <Button size="sm" onClick={() => { void windows.refetch(); }} disabled={windows.isFetching}>Refresh purchases</Button>
    {windows.error && <p role="alert">{formatError(windows.error)}</p>}
    {windows.isPending && <p>Loading purchase windows…</p>}
    {!windows.isPending && !windows.error && windows.data?.windows.length === 0 && windows.data.securityCodes.length === 0 && <p>No purchase window is waiting for an answer.</p>}
    {message && <p role="status">{message}</p>}
    {windows.data?.securityCodes.map(request => <section key={request.windowId} aria-label={`Security code for purchase ${request.purchaseId}`}>
      <h4>Security code needed</h4>
      <p>The approved purchase from {request.merchantDomain} is ready to pay with the card ending {request.cardLast4} and waits for its security code. It is used for this purchase only and kept nowhere. Never send it in a chat.</p>
      <p>Deadline: {new Date(request.deadlineMs).toLocaleString()}</p>
      {/* The daemon takes a security code only on an allowed card-entry surface over this machine, TLS or the tailnet; no <form> or type="password" (condition 5). */}
      {!cardEntryOffered ? (
        <p role="alert">{transportOk ? describeCardEntryRefusal(surface) : describeCardTransportRefusal()}</p>
      ) : (
        <div>
          <Field label="Card security code">
            <Input
              type="text"
              inputMode="numeric"
              className="settings-card-concealed"
              maxLength={4}
              pattern="[0-9]{3,4}"
              value={code.windowId === request.windowId ? code.value : ''}
              onChange={(event) => setCode({ windowId: request.windowId, value: event.target.value.replace(/\D/g, '') })}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void supplyCode(request);
                }
              }}
              disabled={pending !== null}
              {...CARD_INPUT_GUARDS}
            />
          </Field>
          <Button
            type="button"
            onClick={() => { void supplyCode(request); }}
            disabled={pending !== null || code.windowId !== request.windowId || !/^\d{3,4}$/.test(code.value)}
          >
            {pending === request.windowId ? 'Sending code…' : 'Hand the code to this purchase'}
          </Button>
        </div>
      )}
    </section>)}
    {windows.data?.windows.map(window => <section key={window.windowId} aria-label={`Purchase ${window.purchaseId}`}>
      <h4>{window.kind === 'approval' ? 'Approval required' : 'Purchase veto window'}</h4>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{window.notice}</pre>
      <p>Deadline: {new Date(window.deadlineMs).toLocaleString()}</p>
      <Button disabled={pending !== null} onClick={() => { void answer(window, 'approve'); }}>
        {pending === window.windowId ? 'Sending answer…' : window.kind === 'approval' ? 'Approve purchase' : 'Proceed now'}
      </Button>
      <Button variant="danger" disabled={pending !== null} onClick={() => { void answer(window, window.kind === 'approval' ? 'deny' : 'cancel'); }}>
        {window.kind === 'approval' ? 'Deny purchase' : 'Cancel purchase'}
      </Button>
    </section>)}
    {windows.data && windows.data.unreadable.length > 0 && <section aria-label="Unreadable purchase records">
      <h4>Purchases that could not be read</h4>
      {windows.data.unreadable.map(row => <p key={row.purchaseId} role="alert">{row.purchaseId}: {row.reason}</p>)}
    </section>}
    {windows.data?.operations.map(operation => <section key={operation.operationId} aria-label={`Checkout operation ${operation.purchaseId}`}>
      <h4>Checkout {operation.purchaseId}</h4>
      <p>Status: {operation.state}{operation.phase ? ` · ${operation.phase}` : ''}</p>
      <p>{paymentOperationDescription(operation)}</p>
      {operation.totalMinorUnits !== null && operation.currency !== null && <p>Amount: {minorUnitsToMajorText(operation.totalMinorUnits, operation.currency)} {operation.currency}</p>}
      <p>Updated: {new Date(operation.updatedAtMs).toLocaleString()}</p>
      {isLivePaymentOperation(operation.state) && <Button variant="danger" disabled={pending !== null || operation.state === 'cancelling'} onClick={() => { void stop(operation); }}>
        {pending === operation.operationId || operation.state === 'cancelling' ? 'Stopping…' : 'Stop checkout'}
      </Button>}
      {canReconcilePaymentOperation(operation) && <div>
        <p>Inspect the merchant’s order history and your payment statement. If the outcome is still unknown, leave this purchase unchanged and keep its hold.</p>
        <Button disabled={pending !== null || operation.outcome === 'owner-reconciliation-pending-not-purchased'} onClick={() => { setFinding({ operation, outcome: 'purchased' }); setInspected(false); }}>An order was placed</Button>
        <Button disabled={pending !== null || operation.outcome === 'owner-reconciliation-pending-purchased'} onClick={() => { setFinding({ operation, outcome: 'not-purchased' }); setInspected(false); }}>No order was placed</Button>
      </div>}
      {finding?.operation.operationId === operation.operationId && <fieldset disabled={pending !== null}>
        <legend>Confirm merchant-history finding</legend>
        <p>You are recording that {finding.outcome === 'purchased' ? 'an order was placed' : 'no order was placed'} for checkout {operation.purchaseId}. This settles original bookkeeping and never submits another order. A no-order finding releases an unspent hold; already committed spend is not credited.</p>
        <label><input type="checkbox" checked={inspected} onChange={event => setInspected(event.target.checked)} /> I inspected the merchant’s order history and payment statement for this exact checkout.</label>
        <Button disabled={!inspected || pending !== null} onClick={() => { void reconcile(); }}>{pending === operation.operationId ? 'Recording finding…' : 'Record this finding'}</Button>
        <Button variant="ghost" onClick={() => { setFinding(null); setInspected(false); }}>Leave purchase unchanged</Button>
      </fieldset>}
    </section>)}
    <form aria-label="Approve a purchase in advance" onSubmit={(event) => { event.preventDefault(); void approveInAdvance(); }}>
      <fieldset disabled={pending !== null}>
        <legend>Approve a purchase in advance</legend>
        <p>Approve one purchase before an agent starts it: the shop, the item and the most it may cost. Needed when every purchase must be approved first; one purchase begun within five minutes may use it.</p>
        <Field label="Shop domain">
          <Input value={advance.merchantDomain} placeholder="shop.example" onChange={(event) => setAdvance({ ...advance, merchantDomain: event.target.value })} />
        </Field>
        <Field label="Item">
          <Input value={advance.item} placeholder="USB-C cable" onChange={(event) => setAdvance({ ...advance, item: event.target.value })} />
        </Field>
        <Field label="At most">
          <Input value={advance.amount} inputMode="decimal" placeholder="25.00" onChange={(event) => setAdvance({ ...advance, amount: event.target.value })} />
        </Field>
        <Button type="submit" disabled={!advance.merchantDomain.trim() || !advance.item.trim() || !advance.amount.trim()}>
          {pending === 'advance' ? 'Approving…' : 'Approve in advance'}
        </Button>
      </fieldset>
    </form>
    {confirm.element}
  </SettingsBlock>;
}
