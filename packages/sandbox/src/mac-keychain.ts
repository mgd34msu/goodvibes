/** What macOS says of the keychain without ever opening a window. */
import { dlopen, FFIType } from 'bun:ffi';

/** `kSecUnlockStateStatus` */
const IS_UNLOCKED = 1;

function load() {
  return dlopen('/System/Library/Frameworks/Security.framework/Security', {
    SecKeychainGetStatus: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
}

let calls: ReturnType<typeof load> | undefined;

/**
 * Whether the user's keychain is unlocked. No command tells that: `security show-keychain-info` has macOS unlock the
 * keychain first, with the window that asks for the password. Throws when macOS can't say it.
 */
export function isMacKeychainUnlocked(): boolean {
  const status = new Uint32Array(1);
  const code = (calls ??= load()).SecKeychainGetStatus(null, status);
  if (code !== 0) throw new Error(`macOS does not say whether the keychain is unlocked (${code})`);
  return (status[0]! & IS_UNLOCKED) !== 0;
}
