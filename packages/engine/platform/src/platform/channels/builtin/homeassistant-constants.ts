import type { ChannelSurface } from '../types.js';

export const HOME_ASSISTANT_SURFACE = 'homeassistant' as const satisfies ChannelSurface;
export const HOME_ASSISTANT_WEBHOOK_PATH = '/webhook/homeassistant';
export const HOME_ASSISTANT_DEFAULT_EVENT_TYPE = 'goodvibes_message';
