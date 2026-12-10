import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  harnessesClient,
  type HarnessAuthFlowSnapshot,
  type HarnessAuthStatusResult,
} from '../../lib/goodvibes/harnesses';
import { formatError } from '../../lib/errors';
import { useToast } from '../../lib/toast';
import { Button } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { Input } from '../ui/Field';
import { StatusDot } from '../ui/StatusDot';

type SubscriptionHarnessId = 'claude-code' | 'muse';

const HARNESS_CARDS: readonly {
  readonly id: SubscriptionHarnessId;
  readonly title: string;
  readonly subtitle: string;
  readonly defaultMethod?: string;
  readonly supportsInAppAuth: boolean;
}[] = [
  {
    id: 'claude-code',
    title: 'Claude Code',
    subtitle: 'claude-agent-sdk over local claude CLI',
    defaultMethod: 'claudeai',
    supportsInAppAuth: true,
  },
  {
    id: 'muse',
    title: 'Muse Code',
    subtitle: '@muse-code/sdk MSP over local muse CLI (muse login)',
    supportsInAppAuth: false,
  },
] as const;

const CLAUDE_AUTH_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;

function safeHarnessAuthUrl(harnessId: SubscriptionHarnessId, rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/u.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (harnessId === 'claude-code') {
      return CLAUDE_AUTH_HOSTS.test(parsed.hostname) ? parsed.toString() : null;
    }
    return null;
  } catch {
    return null;
  }
}

function isSameMachineBrowser(): boolean {
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function isFlowActivePhase(phase: HarnessAuthFlowSnapshot['phase'] | undefined): boolean {
  return phase === 'starting' || phase === 'waiting' || phase === 'verifying';
}

function HarnessSubscriptionCard({
  harnessId,
  title,
  subtitle,
  defaultMethod,
  supportsInAppAuth,
}: {
  readonly harnessId: SubscriptionHarnessId;
  readonly title: string;
  readonly subtitle: string;
  readonly defaultMethod?: string;
  readonly supportsInAppAuth: boolean;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [fallbackFlow, setFallbackFlow] = useState<HarnessAuthFlowSnapshot | null>(null);
  const [codeValue, setCodeValue] = useState('');

  const authStatus = useQuery({
    queryKey: ['harnesses', 'auth', harnessId],
    queryFn: ({ signal }) => harnessesClient.authStatus(harnessId, undefined, signal),
    refetchInterval: (query) => {
      const serverPhase = query.state.data?.activeFlow?.phase;
      if (isFlowActivePhase(serverPhase)) return 1500;
      return false;
    },
  });

  const prevLoggedInRef = useRef<boolean | undefined>(authStatus.data?.loggedIn);
  const refreshGenRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    refreshGenRef.current += 1;
    refreshAbortRef.current?.abort();
  }, []);

  // Read-only cache consumers: manual refreshMutation populates them without
  // firing duplicate concurrent unforced CLI probes.
  const usageQuery = useQuery({
    queryKey: ['harnesses', 'usage', harnessId],
    enabled: false,
    queryFn: ({ signal }) => harnessesClient.usage(harnessId, {}, signal),
  });

  const modelsQuery = useQuery({
    queryKey: ['harnesses', 'models', harnessId],
    enabled: false,
    queryFn: ({ signal }) => harnessesClient.models(harnessId, {}, signal),
  });

  // Server snapshot always takes precedence so polling updates are never shadowed.
  const flow = authStatus.data?.activeFlow ?? fallbackFlow;
  const flowRunning = isFlowActivePhase(flow?.phase);
  const flowFailed = flow?.phase === 'failed';
  const safeAuthUrl = safeHarnessAuthUrl(harnessId, flow?.authorizationUrl);

  const patchAuthCacheFlow = (next: HarnessAuthFlowSnapshot | undefined): void => {
    setFallbackFlow(next ?? null);
    queryClient.setQueryData<HarnessAuthStatusResult | undefined>(
      ['harnesses', 'auth', harnessId],
      (prev) => (prev ? { ...prev, activeFlow: next } : prev),
    );
  };

  const refreshMutation = useMutation({
    onMutate: () => {
      refreshAbortRef.current?.abort();
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      const gen = ++refreshGenRef.current;
      return { gen, controller };
    },
    mutationFn: async () => {
      const controller = refreshAbortRef.current ?? new AbortController();
      const gen = refreshGenRef.current;
      await queryClient.cancelQueries({ queryKey: ['harnesses', 'usage', harnessId] });
      await queryClient.cancelQueries({ queryKey: ['harnesses', 'models', harnessId] });
      const [status, usage, models] = await Promise.all([
        harnessesClient.authStatus(harnessId, undefined, controller.signal),
        harnessesClient.usage(harnessId, { forceRefresh: true }, controller.signal),
        harnessesClient.models(harnessId, { forceRefresh: true }, controller.signal),
      ]);
      return { gen, status, usage, models };
    },
    onSuccess: ({ gen, status, usage, models }) => {
      if (gen !== refreshGenRef.current) return;
      setFallbackFlow(null);
      queryClient.setQueryData(['harnesses', 'auth', harnessId], status);
      queryClient.setQueryData(['harnesses', 'usage', harnessId], usage);
      queryClient.setQueryData(['harnesses', 'models', harnessId], models);
    },
    onError: (err, _vars, context) => {
      if (context && (context.controller.signal.aborted || context.gen !== refreshGenRef.current)) {
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      toast({ title: `Could not refresh ${title}`, description: formatError(err), tone: 'danger' });
    },
  });

  // Only auto-refresh after an observed server `false -> true` sign-in transition
  // on in-app OAuth harnesses (never on initial mount or remount, and never for Muse).
  useEffect(() => {
    const nowLoggedIn = authStatus.data?.loggedIn;
    if (nowLoggedIn === undefined) return;
    if (supportsInAppAuth && prevLoggedInRef.current === false && nowLoggedIn === true) {
      setFallbackFlow(null);
      setCodeValue('');
      refreshMutation.mutate();
    }
    prevLoggedInRef.current = nowLoggedIn;
  }, [authStatus.data?.loggedIn, supportsInAppAuth]);

  const startMutation = useMutation({
    mutationFn: () => {
      if (harnessId === 'muse') {
        throw new Error('Muse Code uses `muse login` in your terminal.');
      }
      return harnessesClient.authStart(harnessId, {
        ...(defaultMethod ? { methodId: defaultMethod } : {}),
        ...(harnessId === 'claude-code' ? { sameMachine: isSameMachineBrowser() } : {}),
      });
    },
    onSuccess: (next) => {
      patchAuthCacheFlow(next);
      if (next.phase === 'failed' && next.message) {
        toast({ title: `${title} sign-in failed`, description: next.message, tone: 'danger' });
      }
      void queryClient.invalidateQueries({ queryKey: ['harnesses', 'auth', harnessId] });
    },
    onError: (err) => {
      toast({ title: `Could not start ${title} sign-in`, description: formatError(err), tone: 'danger' });
    },
  });

  const submitMutation = useMutation({
    mutationFn: (vars: { readonly flowId: string; readonly code: string }) => {
      if (harnessId === 'muse') {
        throw new Error('Muse Code uses `muse login` in your terminal.');
      }
      return harnessesClient.authSubmitCode(harnessId, vars.flowId, vars.code);
    },
    onSuccess: (next) => {
      patchAuthCacheFlow(next);
      setCodeValue('');
      void queryClient.invalidateQueries({ queryKey: ['harnesses', 'auth', harnessId] });
    },
    onError: (err) => {
      toast({ title: `Could not submit ${title} code`, description: formatError(err), tone: 'danger' });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (flowId?: string) => {
      if (harnessId === 'muse') {
        return Promise.resolve({ cancelled: false });
      }
      return harnessesClient.authCancel(harnessId, flowId);
    },
    onSuccess: () => {
      patchAuthCacheFlow(undefined);
      setCodeValue('');
      void queryClient.invalidateQueries({ queryKey: ['harnesses', 'auth', harnessId] });
    },
    onError: (err) => {
      toast({ title: `Could not cancel ${title} sign-in`, description: formatError(err), tone: 'danger' });
    },
  });

  const logoutMutation = useMutation({
    onMutate: () => {
      // Cancel any in-flight refresh so pre-logout quota/models cannot resurrect after sign-out.
      refreshGenRef.current += 1;
      refreshAbortRef.current?.abort();
    },
    mutationFn: () => {
      if (harnessId === 'muse') {
        throw new Error('Muse Code manages sign-out in your terminal.');
      }
      return harnessesClient.authLogout(harnessId);
    },
    onSuccess: (res) => {
      if (!res.ok) {
        toast({ title: `Could not sign out of ${title}`, description: res.message, tone: 'danger' });
        void queryClient.invalidateQueries({ queryKey: ['harnesses', 'auth', harnessId] });
        return;
      }
      patchAuthCacheFlow(undefined);
      setCodeValue('');
      queryClient.removeQueries({ queryKey: ['harnesses', 'usage', harnessId] });
      queryClient.removeQueries({ queryKey: ['harnesses', 'models', harnessId] });
      toast({ title: res.message });
      void queryClient.invalidateQueries({ queryKey: ['harnesses', 'auth', harnessId] });
    },
    onError: (err) => {
      toast({ title: `Could not sign out of ${title}`, description: formatError(err), tone: 'danger' });
    },
  });

  const loggedIn = authStatus.data?.loggedIn ?? false;
  const available = authStatus.data?.available ?? false;
  const accountLabel = authStatus.data?.account?.planLabel
    ?? authStatus.data?.account?.email
    ?? (!available
      ? 'CLI not installed'
      : !supportsInAppAuth
        ? 'CLI ready (muse login)'
        : loggedIn
          ? 'Signed in'
          : 'Not signed in');

  return (
    <div className="gv-card" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <StatusDot tone={loggedIn ? 'ok' : available ? 'warn' : 'idle'} />
          <div>
            <div style={{ fontWeight: 600, fontSize: '13px' }}>{title}</div>
            <div className="settings-mono" style={{ fontSize: '11px', opacity: 0.7 }}>{subtitle}</div>
          </div>
          <Chip tone={loggedIn ? 'ok' : 'idle'}>{accountLabel}</Chip>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <Button
            variant="outline"
            size="sm"
            disabled={refreshMutation.isPending}
            onClick={() => refreshMutation.mutate()}
          >
            {refreshMutation.isPending ? 'Checking…' : 'Check limits & models'}
          </Button>
          {supportsInAppAuth && available && !loggedIn && (
            <Button variant="primary" size="sm" disabled={startMutation.isPending} onClick={() => startMutation.mutate()}>
              Sign in
            </Button>
          )}
          {supportsInAppAuth && loggedIn && (
            <Button variant="outline" size="sm" disabled={logoutMutation.isPending} onClick={() => logoutMutation.mutate()}>
              Sign out
            </Button>
          )}
        </div>
      </div>

      {!supportsInAppAuth && authStatus.data?.message && (
        <div style={{ fontSize: '12px', opacity: 0.78 }}>{authStatus.data.message}</div>
      )}

      {flowFailed && flow?.message && (
        <div
          role="alert"
          style={{
            fontSize: '12px',
            padding: '8px 10px',
            borderRadius: '8px',
            color: 'var(--bad, #ef4444)',
            background: 'rgba(239, 68, 68, 0.1)',
          }}
        >
          {flow.message}
        </div>
      )}

      {flowRunning && flow && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: '8px', background: 'var(--surface-2, rgba(255,255,255,0.04))' }}>
          {flow.message && <div style={{ fontSize: '12px' }}>{flow.message}</div>}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {safeAuthUrl && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => window.open(safeAuthUrl, '_blank', 'noopener,noreferrer')}
              >
                Open sign-in page
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={cancelMutation.isPending} onClick={() => cancelMutation.mutate(flow.flowId)}>
              Cancel
            </Button>
          </div>
          {flow.acceptsCode && flow.phase === 'waiting' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Input
                value={codeValue}
                onChange={(e) => setCodeValue(e.target.value)}
                placeholder="Paste sign-in code or callback URL"
                aria-label={`${title} sign-in code`}
              />
              <Button
                variant="primary"
                size="sm"
                disabled={!codeValue.trim() || submitMutation.isPending}
                onClick={() => submitMutation.mutate({ flowId: flow.flowId, code: codeValue.trim() })}
              >
                Submit code
              </Button>
            </div>
          )}
        </div>
      )}

      {usageQuery.data && usageQuery.data.windows.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {usageQuery.data.windows.map((w) => {
            const pct = Math.max(0, Math.min(100, w.usedPercent));
            return (
              <div key={w.id} style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px' }}>
                  <span>{w.label}{w.resetsAt ? ` · resets ${w.resetsAt}` : ''}</span>
                  <span>{Math.round(pct)}%</span>
                </div>
                <div style={{ height: '4px', borderRadius: '2px', background: 'var(--line, rgba(255,255,255,0.12))', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${pct}%`,
                      height: '100%',
                      background: pct >= 90 ? 'var(--bad, #ef4444)' : pct >= 70 ? 'var(--warn, #f59e0b)' : 'var(--ok, #10b981)',
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      {usageQuery.data && usageQuery.data.windows.length === 0 && usageQuery.data.message && (
        <div style={{ fontSize: '11px', opacity: 0.7 }}>{usageQuery.data.message}</div>
      )}

      {modelsQuery.data && modelsQuery.data.models.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {modelsQuery.data.models.map((m) => (
            <Chip key={m.id} tone={m.isDefault ? 'ok' : 'idle'}>
              {m.name}{m.effortLevels && m.effortLevels.length > 0 ? ` (${m.effortLevels.join('/')})` : ''}
            </Chip>
          ))}
        </div>
      )}
    </div>
  );
}

export function HarnessSubscriptionsPanel() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      {HARNESS_CARDS.map((card) => (
        <HarnessSubscriptionCard
          key={card.id}
          harnessId={card.id}
          title={card.title}
          subtitle={card.subtitle}
          defaultMethod={card.defaultMethod}
          supportsInAppAuth={card.supportsInAppAuth}
        />
      ))}
    </div>
  );
}
