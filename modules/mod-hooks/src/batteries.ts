import { defineBattery, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Hooks System One battery lifted from `main@0793f5bee:platform/hooks/batteries/**`.
 */

export const hookContractSearchBattery = defineBattery({
  name: 'engine.hooks.contract-match',
  version: 1,
  description: 'Assesses whether an active hook policy rule applies semantically to a described tool invocation or workflow contract.',
  accuracyFloor: 0.9,
  items: {
    applies: yesNo(
      'Does the described hook rule (`ruleDescription`) apply to this tool action (`toolName`, `summary`)?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'matching migration guard', state: { ruleDescription: 'Block schema drop migrations without backup', toolName: 'exec', summary: 'psql -c "DROP TABLE users;"' }, expect: { applies: 'yes' } },
    { name: 'unrelated unit test', state: { ruleDescription: 'Block schema drop migrations without backup', toolName: 'exec', summary: 'bun run test' }, expect: { applies: 'no' } },
  ],
});

export const hooksDecisionBatteries = [hookContractSearchBattery] as const;

registerDecisionBatteries(hooksDecisionBatteries);
