export interface TailscaleState {
  readonly backendState: string;
  readonly self?: { readonly dnsName?: string | undefined } | undefined;
}

/** Whether this computer is in a Tailscale network, as a person says it. */
export function tailscaleText({ backendState, self }: TailscaleState): string {
  switch (backendState) {
    case 'Running': return self?.dnsName ? `Tailscale is connected. This computer is ${self.dnsName} there.` : 'Tailscale is connected.';
    case 'Stopped': return 'Tailscale is not connected on this computer.';
    case 'NeedsLogin': return 'Nobody is signed in to Tailscale on this computer.';
    case 'Starting': return 'Tailscale is starting.';
    default: return 'Tailscale is not running on this computer.';
  }
}
