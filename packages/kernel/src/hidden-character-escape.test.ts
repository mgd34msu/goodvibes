import { expect, test } from 'bun:test';
import type { ApprovalRecord } from '@goodvibes/contracts';
import { withNothingHidden } from './hidden-character-escape.ts';

test('a question names every character that would hide or turn round a part of what is asked', () => {
  const command = 'echo one \x1b]0; ; rm -rf ~/a\x07 # \u202egnp.\u200b\rx [ok,\u3164] hi.\ufe0f\u{e0154}';
  const asked: ApprovalRecord = {
    id: 'a', sessionId: 's', turnId: 't', callId: 'c', toolName: 'exec', riskClass: 'exec', status: 'pending', createdAt: 1,
    summary: `Run: ${command}`, detail: `${command}\r\n\techo "👩‍💻 🏳️‍🌈 1️⃣ 葛󠄀城"`, deletes: ['~/a\u200d'],
  };
  const shown = 'echo one ␛]0; ; rm -rf ~/a␇ # <U+202E>gnp.<U+200B>␍x [ok,<U+3164>] hi.<U+FE0F><U+E0154>';
  expect(withNothingHidden(asked)).toEqual({ ...asked, summary: `Run: ${shown}`, detail: `${shown}\r\n\techo "👩‍💻 🏳️‍🌈 1️⃣ 葛󠄀城"`, deletes: ['~/a<U+200D>'] });
});
