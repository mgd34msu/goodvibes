import { describe, expect, test } from 'bun:test';
import { isStepUpRequiredError } from './step-up-rpc.ts';

describe('isStepUpRequiredError classification', () => {
  test('does not misclassify ordinary errors containing standalone 428 numbers as WebAuthn step-up challenges', () => {
    expect(isStepUpRequiredError(new Error('PR #428 cannot be merged due to conflicts'))).toBe(false);
    expect(isStepUpRequiredError(new Error('SyntaxError at line 428 column 12'))).toBe(false);
    expect(isStepUpRequiredError(new Error('Process exited with pid 428'))).toBe(false);
    expect(isStepUpRequiredError(new Error('Wrote 428 bytes to stdout'))).toBe(false);
    expect(isStepUpRequiredError('Issue 428 not found')).toBe(false);
  });

  test('detects genuine structured and HTTP 428 / STEP_UP_REQUIRED challenges', () => {
    expect(isStepUpRequiredError({ status: 428, message: 'Passkey required' })).toBe(true);
    expect(isStepUpRequiredError({ code: 'STEP_UP_REQUIRED', message: 'Verify' })).toBe(true);
    expect(isStepUpRequiredError(new Error('HTTP 428 Precondition Required'))).toBe(true);
    expect(isStepUpRequiredError(new Error('RPC failed (428)'))).toBe(true);
    expect(isStepUpRequiredError(new Error('Daemon returned status: 428'))).toBe(true);
    expect(isStepUpRequiredError(new Error('428 STEP_UP_REQUIRED: Passkey required'))).toBe(true);
    expect(isStepUpRequiredError(new Error('Step-up verification required for this action'))).toBe(true);
  });
});
