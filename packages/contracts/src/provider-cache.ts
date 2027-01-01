/** What the providers keep of a chat, as the settings of every app show it. */
import type { ProgramSwitch } from './programs.ts';

export const CACHE_AT_CLAUDE: ProgramSwitch = {
  key: 'promptCache.enabled',
  label: 'Have Claude keep what it has read of a chat',
  description: 'Each step sends the whole chat again, and Claude charges about a tenth of the price for what it has kept. It only keeps what it is asked to. Switched off, every step costs the full price, and no chat is kept ready while you pause.',
  isOnByDefault: true,
};

export const KEEP_AT_PROVIDER: ProgramSwitch = {
  key: 'promptCache.warming.enabled',
  label: 'Keep chats ready at the provider while you pause',
  description: 'Anthropic, OpenAI and Google forget a chat after some minutes, and then your next message makes them read all of it again at the full price. So GoodVibes\' own agent sends them a short request now and then, which also counts as usage. It stops as soon as that would cost more than it saves.',
  isOnByDefault: true,
};

export const HOUR_AT_CLAUDE: ProgramSwitch = {
  key: 'promptCache.extendedTtl',
  label: 'Have Claude keep the instructions and tools for an hour',
  description: 'They stand at the beginning of every chat with GoodVibes\' own agent, and Claude keeps them for five minutes after the last request. To keep them for an hour it charges twice their usual price when it stores them, instead of a quarter more.',
  isOnByDefault: false,
  values: { on: '1h', off: '5m' },
};

/** What the settings let the user turn on and off for GoodVibes' own agent. */
export const OWN_AGENT_SWITCHES: readonly ProgramSwitch[] = [CACHE_AT_CLAUDE, KEEP_AT_PROVIDER, HOUR_AT_CLAUDE];
