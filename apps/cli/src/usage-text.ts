import { whyNotDone } from '@goodvibes/client-runtime';
import {
  joinUsage, UsageHistories, usageCostRemark, usageGaps, usageModelName, usageProgramWords, usageText, usageUnpricedRemark, usageView,
  type UsageClient, type UsageMachineState,
} from '@goodvibes/client-runtime/usage-history';
import { usagePeriod, USAGE_PERIODS, USAGE_PERIOD_NAMES, type UsagePeriod } from '@goodvibes/contracts/usage';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export const terminalTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A period by its short name or by the one it has on the screen. */
export function usagePeriodOf(text: string): UsagePeriod | undefined {
  const words = text.trim().toLowerCase();
  return USAGE_PERIODS.find((period) => period === words || USAGE_PERIOD_NAMES[period].toLowerCase() === words);
}

/** The usage of the machine a client is connected to, for a terminal that has no screen to show it on. */
export async function usageAsText(client: UsageClient, period: UsagePeriod): Promise<string> {
  const request = usagePeriod(period, Date.now(), terminalTimeZone());
  const { error, ...state } = await readUsage(client, request);
  const usage = joinUsage([state], request);
  if (!usage) {
    const why = state.status === 'tooOld' ? 'this GoodVibes service is too old for it' : error ?? 'the service did not answer';
    return `${whyNotDone('Usage is not known', why).replace(/\.$/, '')}.\n`;
  }

  const { total, programs, models } = usageView(usage, 'cost', new Set());
  const list = (title: string, lines: readonly string[]): string[] => lines.length > 0 ? ['', title, ...lines.map((line) => `  ${sanitizeDisplayText(line)}`)] : [];
  const remarks = total.requests > 0 ? [usageCostRemark(total), usageUnpricedRemark(total)] : [];
  return [
    `${USAGE_PERIOD_NAMES[period]}: ${usageText('cost', total)}, ${usageText('tokens', total)} tokens`,
    ...remarks.filter((remark) => remark !== undefined),
    ...list('Programs', programs.map((program) => {
      const { amount, beside } = usageProgramWords('cost', program);
      return `${program.name}: ${amount}${beside ? ` (${beside})` : ''}`;
    })),
    ...list('Models', models.map(({ model, figures }) => `${usageModelName(model)}: ${usageText('cost', figures)} (${usageText('tokens', figures)} tokens)`)),
    ...list('Missing', usageGaps(usage.sources, request)),
    '',
  ].join('\n');
}

/** Asks for it, and goes on until the records are read. */
function readUsage(client: UsageClient, request: ReturnType<typeof usagePeriod>): Promise<UsageMachineState> {
  const usage = new UsageHistories();
  return new Promise((resolve) => {
    usage.subscribe(() => {
      const [state] = usage.states();
      if (state && (state.status === 'done' || state.status === 'failed' || state.status === 'tooOld')) resolve(state);
    });
    usage.show([{ id: 'here', name: 'GoodVibes', client, isReachable: true }], request);
  });
}
