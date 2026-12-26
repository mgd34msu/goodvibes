import { expect, test } from 'bun:test';
import { isMacKeychainUnlocked } from './mac-keychain.ts';

// Nothing else would tell that this call is gone from macOS: a service would only no longer go on once the keychain is unlocked.
test('macOS says whether the keychain is unlocked', () => {
  if (process.platform !== 'darwin') return;
  let said: unknown;
  try {
    said = isMacKeychainUnlocked();
  } catch (err) {
    said = err;
  }
  // The home folder of the tests may have no keychain, which macOS says with a number of its own.
  expect(String(said)).toMatch(/^(?:true|false|Error: macOS does not say .* \(-25\d{3}\))$/);
});
