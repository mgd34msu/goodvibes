// Proves: Function-caller set questions preserve literal `$` replacement metacharacters (`$&`, `$$`, `$` `, `$'`) in member labels without corrupting the prompt sent to the judgment port.
// Red when: `spec.question.replaceAll('{}', member)` interprets `$` metacharacters in `member` and replaces `$&` with `{}` or duplicates surrounding prompt text.
import { describe, expect, test } from 'bun:test';
import { defineFunctionCaller, STAKES_BANDS } from '../src/index.ts';
import { choiceAnswer, fakePort, noulAnswer } from '../src/testing/index.ts';

describe('function caller set-member substitution', () => {
  test('set member labels containing $ metacharacters are inserted verbatim into question prompts', async () => {
    const members = ['plain', 'tag-$&', 'cost-$$', 'pre-$`', "post-$'"] as const;
    const caller = defineFunctionCaller({
      name: 'test.call-dollar-members',
      version: 1,
      description: 'Route a tagging call with literal dollar characters in set members.',
      accuracyFloor: 0.8,
      instructions: 'Pick the function.',
      band: STAKES_BANDS.medium.confidence,
      functions: {
        tag: {
          description: 'Apply tags.',
          args: {
            tags: {
              kind: 'set',
              question: 'PREFIX [{}] SUFFIX',
              members,
            },
          },
        },
      },
      fixtures: [
        { name: 'plain-tag', state: { text: 'tag plain' }, expect: { fn: 'tag', args: { tags: ['plain'] } } },
      ],
    });

    const fake = fakePort((_name, question) =>
      question.type === 'choice' ? choiceAnswer(question, 'tag', 0.99) : noulAnswer(0.95));

    const filled = await caller.fill(fake.port, { text: 'apply all tags' });
    expect(filled.fn).toBe('tag');
    expect(filled.args['tags']).toEqual([...members]);
    expect(fake.requests).toHaveLength(1);

    const asked = fake.requests[0]!.questions;
    members.forEach((member, index) => {
      const q = asked[`tag.tags[${index}]`];
      expect(q).toBeDefined();
      expect(q?.instructions).toBe(`PREFIX [${member}] SUFFIX`);
    });
  });
});
