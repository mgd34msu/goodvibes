import { approvalNetworkText } from '@goodvibes/client-runtime';

/** Whether a command that waits for an answer will have the network. */
export function ApprovalNetwork({ approval }: { readonly approval: Parameters<typeof approvalNetworkText>[0] }) {
  const text = approvalNetworkText(approval);
  return text === undefined ? null : (
    <div className="gv-muted" style={{ fontSize: 12, marginTop: 4 }}>
      <strong>{text}</strong>
      {approval.networkIsolated && <div>“Approve Online” gives it the network for this one run.</div>}
    </div>
  );
}
