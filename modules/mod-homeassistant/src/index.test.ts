import { describe, expect, test } from 'bun:test';
import { HomeAssistantClient } from './index.ts';

describe('mod-homeassistant', () => {
  test('fetches entity states, calls validated domain/service slugs, and rejects traversal', async () => {
    const client = new HomeAssistantClient(async (url) => {
      if (String(url).endsWith('/api/states')) return new Response(JSON.stringify([{ entity_id: 'light.office', state: 'on' }]));
      return new Response(JSON.stringify([{ entity_id: 'light.office', state: 'off' }]));
    });
    client.configure('http://homeassistant.local:8123', 'tok');
    expect((await client.listStates())[0]?.entity_id).toBe('light.office');
    await expect(client.callService('../admin', 'turn_off')).rejects.toThrow(/Invalid Home Assistant/);
    expect(await client.callService('light', 'turn_off', { entity_id: 'light.office' })).toBeDefined();
  });
});
