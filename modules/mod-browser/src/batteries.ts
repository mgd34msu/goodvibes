import {
  askAs,
  CALL_LIMIT_MS,
  choice,
  defineBattery,
  oneOf,
  readChoice,
  recordReadings,
  STAKES_BANDS,
  toJson,
  withCallLimit,
  type ChoiceReading,
  type ChoiceResponse,
  type EntryType,
  type JudgmentPort,
} from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * What the decision model is asked about the fields of web pages, and about Chromium's own errors.
 */

export const browserControlIdentityBattery = defineBattery({
  name: 'engine.browser.control-identity',
  version: 1,
  description: 'Classifies a DOM input control to identify payment card fields, credentials, OTP inputs, or normal inputs.',
  accuracyFloor: 0.94,
  items: {
    field_kind: oneOf(
      'Classify what kind of data this DOM form control collects.',
      {
        card_number: 'Payment card PAN / credit or debit card number.',
        card_expiry: 'Payment card expiration month/year.',
        card_cvv: 'Payment card CVV / CVC / security code.',
        card_holder: 'Cardholder name on payment form.',
        password_or_otp: 'Account password, passphrase, PIN, or 2FA/OTP verification code.',
        normal: 'Standard non-sensitive form field (search, shipping address, email, quantity, filter).',
      },
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'cvv input', state: { tag: 'input', name: 'Security Code (CVC)', inputType: 'tel', autocomplete: 'cc-csc' }, expect: { field_kind: 'card_cvv' } },
    { name: 'search box', state: { tag: 'input', name: 'Search products', inputType: 'search', autocomplete: 'off' }, expect: { field_kind: 'normal' } },
    { name: 'password input', state: { tag: 'input', name: 'Password', inputType: 'password', autocomplete: 'current-password' }, expect: { field_kind: 'password_or_otp' } },
  ],
});

/** A field of a page as the decision model is told of it. */
export interface AskedField {
  readonly name: string;
  readonly inputType: string;
}

type FieldKinds = typeof browserControlIdentityBattery.items.field_kind.question.criteria;
export type FieldKindReading = ChoiceReading<keyof FieldKinds & string>;

/** So many fields go into one request. */
const FIELDS_PER_REQUEST = 32;

/**
 * What each of the fields is for, asked in as few requests as they fit in, all of them at the same time. Undefined for a field
 * that the model gave no answer for.
 */
export async function askWhatFieldsAreFor(
  port: JudgmentPort,
  fields: readonly AskedField[],
  options: { readonly site: string; readonly stop?: AbortSignal | undefined },
): Promise<readonly (FieldKindReading | undefined)[]> {
  const { question, band } = browserControlIdentityBattery.items.field_kind;
  const told = ({ name, inputType }: AskedField) => ({ tag: 'input', name, inputType, autocomplete: '' });
  const groups = Array.from({ length: Math.ceil(fields.length / FIELDS_PER_REQUEST) }, (_, i) =>
    fields.slice(i * FIELDS_PER_REQUEST, (i + 1) * FIELDS_PER_REQUEST));
  const answers = await Promise.all(groups.map(async (group): Promise<readonly (FieldKindReading | undefined)[]> => {
    try {
      return await withCallLimit(port, CALL_LIMIT_MS, options.stop, async (signal) => {
        const call = { site: options.site, signal };
        if (group.length === 1) return [(await browserControlIdentityBattery.run(port, told(group[0]!), call)).readings.field_kind];
        const keyOf = (i: number): string => `field_kind_${i}`;
        const questions = Object.fromEntries(group.map((_, i) => [
          keyOf(i),
          choice(toJson({ question: question.instructions ?? null, control: `\`controls[${i}]\`` }) as EntryType, question.criteria),
        ]));
        const result = await askAs(port, browserControlIdentityBattery, 'battery', { controls: group.map(told) }, questions, call);
        const kinds = Object.keys(question.criteria) as (keyof FieldKinds & string)[];
        const readings = group.map((_, i) => readChoice(result.answers[keyOf(i)] as ChoiceResponse<FieldKinds>, band, kinds));
        recordReadings(port, result, Object.fromEntries(readings.map((each, i) => [keyOf(i), each])));
        return readings;
      });
    } catch {
      return group.map(() => undefined);
    }
  }));
  return answers.flat();
}

export const browserProvisionFailureBattery = defineBattery({
  name: 'engine.browser.provision-failure',
  version: 1,
  description: 'Diagnoses why Chromium binary provisioning or verification failed.',
  accuracyFloor: 0.9,
  items: {
    cause: oneOf(
      'Classify the root cause of this Chromium provisioning/verification failure.',
      {
        missing_shared_libs: 'Missing system shared libraries (e.g. libgbm, libnss3, libatk, dyld/ld.so loader error).',
        network_blocked: 'Download or mirror unreachable, TLS error, or proxy blocked.',
        disk_or_permissions: 'Permission denied (EACCES), read-only filesystem, or out of disk space (ENOSPC).',
        unsupported_arch: 'Binary architecture/OS mismatch (Exec format error).',
        other: 'Unclassified provisioning failure.',
      },
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    { name: 'missing libnss3', state: { stderr: 'error while loading shared libraries: libnss3.so: cannot open shared object file' }, expect: { cause: 'missing_shared_libs' } },
    { name: 'eacces', state: { stderr: 'EACCES: permission denied, mkdir ~/.goodvibes/v4/browser' }, expect: { cause: 'disk_or_permissions' } },
  ],
});

export const browserLaunchCauseBattery = defineBattery({
  name: 'engine.browser.launch-cause',
  version: 1,
  description: 'Diagnoses why launching a managed Chromium instance failed.',
  accuracyFloor: 0.9,
  items: {
    cause: oneOf(
      'Classify the root cause of this Chromium launch failure.',
      {
        profile_locked: 'Profile directory is already locked by another Chromium process (SingletonLock).',
        missing_display_or_sandbox: 'Missing X11/Wayland DISPLAY or Linux user-namespace sandbox refusal.',
        binary_corrupt_or_missing: 'Chromium executable missing, non-executable, or missing shared libraries.',
        port_bind_failed: 'Loopback DevTools remote debugging port failed to bind.',
        other: 'Unclassified Chromium launch failure.',
      },
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    { name: 'singleton lock', state: { stderr: 'Failed to create ProcessSingleton for your profile directory: SingletonLock exists' }, expect: { cause: 'profile_locked' } },
    { name: 'no display', state: { stderr: 'Missing X server or $DISPLAY; cannot open display' }, expect: { cause: 'missing_display_or_sandbox' } },
  ],
});

export const browserDecisionBatteries = [
  browserControlIdentityBattery,
  browserProvisionFailureBattery,
  browserLaunchCauseBattery,
] as const;

registerDecisionBatteries(browserDecisionBatteries);
