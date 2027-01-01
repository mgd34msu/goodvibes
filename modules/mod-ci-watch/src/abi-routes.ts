import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { CI_WATCH_NODE_PREFIX, type ModuleContext } from '@goodvibes/contracts';
import type { RunOfCheck } from '@goodvibes/sandbox';
import type { CiCheckRun, CiFailureReport, CiWatchService, CiWatchTarget, CiWebhookPipeline, PipelineOrigin, ReportedFailure } from './index.ts';

export const MOD_CI_WATCH_OWNED_TABLES = [
  'mod_ci_watch_targets',
  'mod_ci_continuations',
  'mod_ci_known_failures',
  'mod_ci_watch_pauses',
] as const;

export type CiUntrustedContentScreener = (
  origin: string,
  rawText: string,
) => Promise<{ readonly text: string; readonly held: boolean; readonly holdReason?: string | undefined }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function timingSafeSecretEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

function headerCI(headers: Readonly<Record<string, string>> | undefined, name: string): string {
  if (!headers) return '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

export function verifyForgejoWebhookSignature(secret: string, rawBody: string, headerVal: string): boolean {
  const clean = headerVal.trim().toLowerCase().replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeStringEqual(expected, clean);
}

/** With `mayFail` it is about a job that is allowed to fail. The status of a pipeline already takes that into account. */
export function mapGitLabStatusToCiCheck(status: string, mayFail = false): { readonly status: string; readonly conclusion: string | null } {
  const lower = status.toLowerCase();
  if (lower === 'success' || lower === 'passed') return { status: 'completed', conclusion: 'success' };
  if (mayFail && ['failed', 'canceled', 'cancelled'].includes(lower)) return { status: 'completed', conclusion: 'neutral' };
  if (lower === 'failed') return { status: 'completed', conclusion: 'failure' };
  if (lower === 'canceled' || lower === 'cancelled') return { status: 'completed', conclusion: 'cancelled' };
  if (lower === 'skipped') return { status: 'completed', conclusion: 'skipped' };
  return { status: 'in_progress', conclusion: null };
}

/** Seconds, because GitLab and Forgejo give more digits in some answers than in others. */
function secondsOf(time: unknown): number | undefined {
  const at = typeof time === 'string' ? Math.floor(Date.parse(time) / 1000) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** What a whole pipeline of GitLab is called among the checks, as its page there is titled. */
export const gitLabPipelineName = (id: number): string => `Pipeline ${id}`;

/** A pipeline that is started again keeps its number and gets a new end. */
export function runOfGitLabPipeline(id: number, endedAt: unknown): RunOfCheck {
  return { id: `gitlab-pipeline-${id}`, attempt: secondsOf(endedAt) };
}

/** Every new result of a check is a commit status of its own, with its time. Its number is another one in events than in lists. */
export function runOfForgejoStatus(context: string, createdAt: unknown): RunOfCheck | undefined {
  const at = secondsOf(createdAt);
  return at === undefined ? undefined : { id: `status ${context}`, attempt: at };
}

/**
 * What an event of Forgejo or Gitea about a run is about, without `ref` as long as the run goes on. Forgejo has
 * everything in `run`, and names a pull request like a branch there, as `#7`. Gitea has it in `workflow_run` or `workflow_job`.
 */
function forgejoRunOf(payload: Record<string, unknown>): { readonly repository: unknown; readonly ref?: string | undefined; readonly commit?: string | undefined } | undefined {
  const run = [payload['run'], payload['workflow_run'], payload['workflow_job']].find(isRecord);
  if (!run) return undefined;
  const textIn = (...fields: readonly string[]): string | undefined =>
    fields.map((field) => run[field]).find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
  const commit = textIn('commit_sha', 'head_sha');
  const branch = [textIn('head_branch'), textIn('prettyref')].find((name) => name !== undefined && !/^#\d+$/.test(name));
  const isOver = !['queued', 'waiting', 'blocked', 'running', 'in_progress', 'pending', 'requested'].includes(textIn('status')?.toLowerCase() ?? '');
  return { repository: run['repository'], ...(isOver ? { ref: branch ?? commit, commit } : {}) };
}

/** The pipeline that a pipeline or job event of GitLab is about. */
function gitLabPipelineOf(payload: Record<string, unknown>, project: string): CiWebhookPipeline | undefined {
  const numberIn = (from: Record<string, unknown> | undefined, field: string): number | undefined => {
    const value = from?.[field];
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
  };
  const recordIn = (from: Record<string, unknown> | undefined, field: string): Record<string, unknown> | undefined => {
    const value = from?.[field];
    return isRecord(value) ? value : undefined;
  };
  const attributes = recordIn(payload, 'object_attributes');
  const id = attributes ? numberIn(attributes, 'id') : numberIn(payload, 'pipeline_id');
  if (id === undefined) return undefined;
  const source = recordIn(payload, 'source_pipeline');
  const parent = recordIn(source, 'project')?.['path_with_namespace'] === project ? numberIn(source, 'pipeline_id') : undefined;
  const top = numberIn(attributes, 'root_pipeline_id') ?? parent ?? id;
  const mergeRequest = numberIn(recordIn(payload, 'merge_request'), 'iid');
  return {
    id: top,
    ...(top !== id ? { isChild: true } : {}),
    ...(mergeRequest !== undefined ? { mergeRequest } : {}),
  };
}

/** What a pipeline or job event of GitLab says about the run. */
function gitLabRunOf(payload: Record<string, unknown>, pipeline: CiWebhookPipeline | undefined): Pick<CiCheckRun, 'run' | 'commit' | 'detailsUrl'> {
  const attributes = isRecord(payload['object_attributes']) ? payload['object_attributes'] : undefined;
  const address = attributes?.['url'];
  const number = attributes ? attributes['id'] : payload['pipeline_id'];
  if (typeof number !== 'number') return typeof address === 'string' ? { detailsUrl: address } : {};
  const project = isRecord(payload['project']) ? payload['project']['web_url'] : undefined;
  const detailsUrl = typeof address === 'string' ? address : typeof project === 'string' ? `${project}/-/pipelines/${number}` : undefined;
  const run = runOfGitLabPipeline(number, attributes?.['finished_at']);
  const { build_name: name, build_id: id, build_finished_at: finishedAt } = payload;
  // For a merge request it may be the result of merging, which is no commit of the branch.
  const isOfRequest = pipeline?.mergeRequest !== undefined || /^refs\/merge-requests\//.test(String(payload['ref']));
  const commit = isOfRequest ? undefined : attributes?.['sha'] ?? payload['sha'];
  return {
    run: typeof name === 'string' && typeof id === 'number' ? { ...run, job: { name, id, endedAt: secondsOf(finishedAt) } } : run,
    ...(typeof commit === 'string' ? { commit } : {}),
    ...(detailsUrl !== undefined ? { detailsUrl } : {}),
  };
}

function gitLabFailedJobOf(payload: Record<string, unknown>, pipeline: CiWebhookPipeline | undefined): ReportedFailure['job'] {
  const { build_name: name, build_status: status, retries_count: retries, build_failure_reason: reason, sha } = payload;
  if (typeof name !== 'string' || status !== 'failed') return undefined;
  return {
    name,
    retries: typeof retries === 'number' ? retries : 0,
    ...(typeof reason === 'string' ? { reason } : {}),
    // A pipeline that another one has started has a configuration of its own.
    ...(typeof sha === 'string' && !pipeline?.isChild ? { commit: sha } : {}),
  };
}

export function mapForgejoStatusToCiCheck(status: string): { readonly status: string; readonly conclusion: string | null } {
  const lower = status.toLowerCase();
  if (lower === 'success') return { status: 'completed', conclusion: 'success' };
  if (lower === 'failure' || lower === 'error') return { status: 'completed', conclusion: 'failure' };
  if (lower === 'warning') return { status: 'completed', conclusion: 'neutral' };
  if (lower === 'skipped') return { status: 'completed', conclusion: 'skipped' };
  return { status: 'in_progress', conclusion: null };
}

const END_WORDS: Readonly<Record<NonNullable<CiWatchTarget['endedBy']>, string>> = { gone: 'branch gone', 'no-checks': 'no checks', stopped: 'stopped' };

export function publishCiWatchFleetEvent(ctx: ModuleContext, target: CiWatchTarget): void {
  try {
    const status =
      target.endedBy !== undefined || target.lastStatus === 'passing'
        ? 'done'
        : target.lastStatus === 'failing'
          ? 'error'
          : 'running';
    const state = target.endedBy === undefined ? target.lastStatus : END_WORDS[target.endedBy];
    ctx.publishEvent?.({
      type: 'fleet.upserted',
      node: {
        id: CI_WATCH_NODE_PREFIX + target.id,
        kind: 'background-service',
        label: `CI watch ${target.owner}/${target.repo}@${target.ref} (${state})`,
        status,
        isBackgroundService: true,
        updatedAt: Date.now(),
      },
    });
  } catch {
    // Ignore publish errors during teardown or minimal test contexts
  }
}

export interface CiWatchAbiHandlerOptions {
  readonly getActiveService: () => CiWatchService | null;
  readonly isActive: () => boolean;
  readonly isValidationError: (err: unknown) => err is Error;
  readonly onFailure?: ((target: CiWatchTarget, checks?: readonly CiCheckRun[]) => Promise<void> | void) | undefined;
  readonly directDispatchFailure: (target: CiWatchTarget, checks: readonly CiCheckRun[]) => void;
  readonly resolveSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly screenUntrustedContent?: CiUntrustedContentScreener | undefined;
}

export function registerCiWatchAbiHandlers(
  ctx: ModuleContext,
  opts: CiWatchAbiHandlerOptions,
): (target: CiWatchTarget, checks: readonly CiCheckRun[]) => void {
  ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_CI_WATCH_OWNED_TABLES);

  ctx.registerOutboxHandler?.('ci_watch.notify', async (payload) => {
    if (!isRecord(payload)) return;
    const target = payload['target'] as CiWatchTarget | undefined;
    const checks = Array.isArray(payload['checks']) ? (payload['checks'] as readonly CiCheckRun[]) : undefined;
    const from = payload['from'] as PipelineOrigin | undefined;
    if (!target || !opts.onFailure) return;
    const failure = from ? await confirm({ target, checks: checks ?? [] }, from) : { target, checks };
    if (failure) await opts.onFailure(opts.getActiveService()?.asReported(failure.target) ?? failure.target, failure.checks);
  }, { replayClass: 'replay_safe' });

  /** What has failed by now, see `CiWatchService.confirmFailure`. */
  const confirm = async (told: CiFailureReport, from: PipelineOrigin): Promise<CiFailureReport | undefined> => {
    const svc = opts.getActiveService();
    if (!svc) return told;
    const failure = await svc.confirmFailure(told, from);
    const latest = svc.get(told.target.id);
    if (failure !== told && latest && opts.isActive()) publishCiWatchFleetEvent(ctx, latest);
    return failure;
  };

  /** With `from`, the failure of a GitLab pipeline that no longer decides on what is watched starts nothing. */
  const dispatchFailure = (target: CiWatchTarget, checks: readonly CiCheckRun[], from?: PipelineOrigin): void => {
    if (!opts.isActive()) return;
    if (ctx.enqueueOutbox && opts.onFailure) {
      ctx.enqueueOutbox(
        'ci_watch.notify',
        { target, checks, ...(from ? { from } : {}) },
        { replayClass: 'replay_safe' },
      );
      return;
    }
    if (!from) {
      opts.directDispatchFailure(target, checks);
      return;
    }
    void confirm({ target, checks }, from).then((failure) => {
      if (failure) opts.directDispatchFailure(failure.target, failure.checks);
    });
  };

  ctx.registerHttpRoute?.({
    method: 'POST',
    path: '/api/webhooks/gitlab',
    auth: 'public',
    description: 'Verified GitLab CI webhook receiver (X-Gitlab-Token)',
    handler: async (req) => {
      const expectedToken =
        (await opts.resolveSecretAsync?.('GITLAB_WEBHOOK_SECRET'))
        ?? (await opts.resolveSecretAsync?.('gitlab.webhookSecret'));
      if (!expectedToken) {
        return {
          status: 503,
          body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'GitLab webhook secret is not configured' },
        };
      }
      const presentedToken = headerCI(req.headers, 'x-gitlab-token');
      if (!presentedToken || !timingSafeSecretEqual(presentedToken, expectedToken)) {
        return {
          status: 401,
          body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid X-Gitlab-Token header' },
        };
      }
      const payload = isRecord(req.body) ? req.body : null;
      if (!payload) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_WEBHOOK', message: 'Expected JSON object payload' },
        };
      }
      const project = isRecord(payload['project']) ? payload['project'] : undefined;
      const pathWithNs = typeof project?.['path_with_namespace'] === 'string'
        ? project['path_with_namespace'].trim()
        : '';
      const slashIdx = pathWithNs.lastIndexOf('/');
      const owner = slashIdx > 0 ? pathWithNs.slice(0, slashIdx) : '';
      const repo = slashIdx > 0 ? pathWithNs.slice(slashIdx + 1) : '';
      const objAttrs = isRecord(payload['object_attributes']) ? payload['object_attributes'] : undefined;
      const ref = (typeof objAttrs?.['ref'] === 'string' && objAttrs['ref'].trim())
        || (typeof payload['ref'] === 'string' && payload['ref'].trim())
        || '';
      const rawStatus = (typeof objAttrs?.['status'] === 'string' && objAttrs['status'])
        || (typeof payload['build_status'] === 'string' && payload['build_status'])
        || 'pending';
      const rawExcerpt = typeof objAttrs?.['failure_reason'] === 'string'
        ? objAttrs['failure_reason']
        : typeof payload['build_failure_reason'] === 'string'
          ? payload['build_failure_reason']
          : undefined;
      let safeExcerpt: string | undefined;
      let excerptHeld = false;
      if (rawExcerpt && opts.screenUntrustedContent) {
        const screened = await opts.screenUntrustedContent(`gitlab-webhook:${pathWithNs || 'unknown'}`, rawExcerpt);
        if (screened.held) {
          excerptHeld = true;
          safeExcerpt = undefined;
        } else {
          safeExcerpt = screened.text;
        }
      } else {
        safeExcerpt = rawExcerpt;
      }
      let matchedCount = 0;
      let newlyFailingCount = 0;
      const svc = opts.getActiveService();
      if (svc && owner && repo && ref) {
        const mapped = mapGitLabStatusToCiCheck(rawStatus, payload['build_allow_failure'] === true);
        const rawCheckName =
          (typeof payload['build_name'] === 'string' && payload['build_name'].trim())
          || (typeof objAttrs?.['id'] === 'number' ? gitLabPipelineName(objAttrs['id']) : 'Pipeline');
        let checkName = rawCheckName;
        if (opts.screenUntrustedContent) {
          const screenedName = await opts.screenUntrustedContent(`gitlab-webhook-name:${pathWithNs || 'unknown'}`, rawCheckName);
          if (screenedName.held) {
            excerptHeld = true;
            checkName = 'Pipeline';
          } else {
            checkName = screenedName.text;
          }
        }
        const isPipelineEvent = payload['object_kind'] === 'pipeline';
        const pipelineIsOver = isPipelineEvent && mapped.status === 'completed';
        const pipeline = gitLabPipelineOf(payload, pathWithNs);
        let ingested: ReturnType<CiWatchService['ingestWebhookCheckEvent']>;
        try {
          ingested = svc.ingestWebhookCheckEvent(await svc.weighFailures({
            forge: 'gitlab',
            owner,
            repo,
            ref,
            ...(pipeline ? { pipeline } : {}),
            checks: [{
              name: checkName,
              status: mapped.status,
              conclusion: mapped.conclusion,
              ...gitLabRunOf(payload, pipeline),
              ...(safeExcerpt ? { jobLogExcerpt: safeExcerpt } : {}),
            }],
          }, { job: gitLabFailedJobOf(payload, pipeline) }));
        } catch (err) {
          if (opts.isValidationError(err)) {
            return {
              status: 400,
              body: { ok: false, code: 'INVALID_WEBHOOK', message: err.message },
            };
          }
          throw err;
        }
        matchedCount = ingested.matched.length;
        newlyFailingCount = ingested.newlyFailing.length;
        for (const matchedTarget of ingested.matched) {
          if (opts.isActive()) publishCiWatchFleetEvent(ctx, matchedTarget);
        }
        const from = pipeline ? { ref, pipeline } : undefined;
        const dispatched = excerptHeld ? [] : ingested.newlyFailing;
        for (const failingTarget of dispatched) {
          dispatchFailure(failingTarget, ingested.checks, from);
        }
        if (pipelineIsOver) {
          const others = ingested.matched.filter((target) => !dispatched.includes(target));
          void svc.checkAfterWebhook(others, ingested.checks, (target, checks, newlyFailing) => {
            if (!opts.isActive()) return;
            publishCiWatchFleetEvent(ctx, target);
            if (newlyFailing) dispatchFailure(target, checks);
          }, from);
        }
      }
      return {
        status: 200,
        body: { ok: true, forge: 'gitlab', matchedWatches: matchedCount, newlyFailing: newlyFailingCount, quarantined: excerptHeld },
      };
    },
  });

  ctx.registerHttpRoute?.({
    method: 'POST',
    path: '/api/webhooks/forgejo',
    auth: 'public',
    description: 'Verified Forgejo/Gitea HMAC-SHA256 webhook receiver',
    handler: async (req) => {
      const secret =
        (await opts.resolveSecretAsync?.('FORGEJO_WEBHOOK_SECRET'))
        ?? (await opts.resolveSecretAsync?.('forgejo.webhookSecret'));
      if (!secret) {
        return {
          status: 503,
          body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'Forgejo webhook secret is not configured' },
        };
      }
      const sigHeader =
        headerCI(req.headers, 'x-forgejo-signature')
        || headerCI(req.headers, 'x-gitea-signature')
        || headerCI(req.headers, 'x-hub-signature-256');
      if (typeof req.rawBody !== 'string' || !sigHeader || !verifyForgejoWebhookSignature(secret, req.rawBody, sigHeader)) {
        return {
          status: 401,
          body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid Forgejo webhook HMAC signature' },
        };
      }
      const payload = isRecord(req.body) ? req.body : null;
      if (!payload) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_WEBHOOK', message: 'Expected JSON object payload' },
        };
      }
      const ended = forgejoRunOf(payload);
      const repoObj = [payload['repository'], ended?.repository].find(isRecord);
      const ownerObj = repoObj && isRecord(repoObj['owner']) ? repoObj['owner'] : undefined;
      const fullName = typeof repoObj?.['full_name'] === 'string' ? repoObj['full_name'].trim() : '';
      const [fullOwner, fullRepo] = fullName.includes('/') ? fullName.split('/', 2) : ['', ''];
      const owner = (typeof ownerObj?.['login'] === 'string' && ownerObj['login'])
        || (typeof ownerObj?.['username'] === 'string' && ownerObj['username'])
        || fullOwner
        || '';
      const repo = (typeof repoObj?.['name'] === 'string' && repoObj['name']) || fullRepo || '';
      const ref =
        (typeof payload['branch'] === 'string' && payload['branch'].trim())
        || (typeof payload['sha'] === 'string' && payload['sha'].trim())
        || (typeof payload['ref'] === 'string' && payload['ref'].replace(/^refs\/heads\//, '').trim())
        || '';
      const rawState =
        (typeof payload['state'] === 'string' && payload['state'])
        || (typeof payload['status'] === 'string' && payload['status'])
        || 'pending';
      const rawExcerpt = typeof payload['description'] === 'string' ? payload['description'] : undefined;
      let safeExcerpt: string | undefined;
      let excerptHeld = false;
      if (rawExcerpt && opts.screenUntrustedContent) {
        const screened = await opts.screenUntrustedContent(`forgejo-webhook:${owner}/${repo}`, rawExcerpt);
        if (screened.held) {
          excerptHeld = true;
          safeExcerpt = undefined;
        } else {
          safeExcerpt = screened.text;
        }
      } else {
        safeExcerpt = rawExcerpt;
      }
      let matchedCount = 0;
      let newlyFailingCount = 0;
      const svc = opts.getActiveService();
      if (svc && owner && repo && ended) {
        try {
          const matched = ended.ref === undefined ? [] : await svc.lookAfterWebhook(
            { forge: 'forgejo', owner, repo, ref: ended.ref, commit: ended.commit },
            (target, checks, newlyFailing) => {
              if (!opts.isActive()) return;
              publishCiWatchFleetEvent(ctx, target);
              if (newlyFailing) dispatchFailure(target, checks);
            },
          );
          matchedCount = matched.length;
        } catch (err) {
          if (opts.isValidationError(err)) return { status: 400, body: { ok: false, code: 'INVALID_WEBHOOK', message: err.message } };
          throw err;
        }
      } else if (svc && owner && repo && ref) {
        const mapped = mapForgejoStatusToCiCheck(rawState);
        const rawCheckName =
          (typeof payload['context'] === 'string' && payload['context'].trim())
          || 'Check';
        let checkName = rawCheckName;
        if (opts.screenUntrustedContent) {
          const screenedName = await opts.screenUntrustedContent(`forgejo-webhook-name:${owner}/${repo}`, rawCheckName);
          if (screenedName.held) {
            excerptHeld = true;
            checkName = 'Check';
          } else {
            checkName = screenedName.text;
          }
        }
        const commit = typeof payload['sha'] === 'string' && payload['sha'].trim() ? payload['sha'].trim() : undefined;
        let ingested: ReturnType<CiWatchService['ingestWebhookCheckEvent']>;
        try {
          ingested = svc.ingestWebhookCheckEvent(await svc.weighFailures({
            forge: 'forgejo',
            owner,
            repo,
            ref,
            ...(commit !== undefined ? { commit } : {}),
            checks: [{
              name: checkName,
              status: mapped.status,
              conclusion: mapped.conclusion,
              run: runOfForgejoStatus(rawCheckName, payload['created_at']),
              ...(commit !== undefined ? { commit } : {}),
              ...(typeof payload['target_url'] === 'string' ? { detailsUrl: payload['target_url'] } : {}),
              ...(safeExcerpt ? { jobLogExcerpt: safeExcerpt } : {}),
            }],
          }));
        } catch (err) {
          if (opts.isValidationError(err)) {
            return {
              status: 400,
              body: { ok: false, code: 'INVALID_WEBHOOK', message: err.message },
            };
          }
          throw err;
        }
        matchedCount = ingested.matched.length;
        newlyFailingCount = ingested.newlyFailing.length;
        for (const matchedTarget of ingested.matched) {
          if (opts.isActive()) publishCiWatchFleetEvent(ctx, matchedTarget);
        }
        if (!excerptHeld) {
          for (const failingTarget of ingested.newlyFailing) {
            dispatchFailure(failingTarget, ingested.checks);
          }
        }
      }
      return {
        status: 200,
        body: { ok: true, forge: 'forgejo', matchedWatches: matchedCount, newlyFailing: newlyFailingCount, quarantined: excerptHeld },
      };
    },
  });

  return dispatchFailure;
}
