/** Says that the project's repository is on another server than the one that is set up for its forge. */
export function ForgeServerMismatch({ server, forge }: { readonly server: string; readonly forge: string }) {
  return (
    <div role="status">
      This repository is on {server}, and GoodVibes isn't set up for that server. It uses one server for {forge} at a time, so this one replaces any other.
    </div>
  );
}
