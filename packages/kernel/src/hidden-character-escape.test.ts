import { expect, test } from 'bun:test';
import type { ApprovalRecord } from '@goodvibes/contracts';
import { withNothingHidden } from './hidden-character-escape.ts';

test('a question names every character that would hide or turn round a part of what is asked', () => {
  const command = 'echo one \x1b]0; ; rm -rf ~/a\x07 # \u202egnp.\u200b\rx';
  const asked: ApprovalRecord = {
    id: 'a', sessionId: 's', turnId: 't', callId: 'c', toolName: 'exec', riskClass: 'exec', status: 'pending', createdAt: 1,
    summary: `Run: ${command}`, detail: `${command}\r\n\techo "👩‍💻"`, deletes: ['~/a\u200d'],
  };
  const shown = 'echo one ␛]0; ; rm -rf ~/a␇ # <U+202E>gnp.<U+200B>␍x';
  expect(withNothingHidden(asked)).toEqual({ ...asked, summary: `Run: ${shown}`, detail: `${shown}\r\n\techo "👩‍💻"`, deletes: ['~/a<U+200D>'] });
});
