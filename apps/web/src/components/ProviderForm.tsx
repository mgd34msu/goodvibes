/** What a provider in the settings needs: its key, and with some of them a project or a region. */
import { useRef, useState } from 'react';
import { changedAccess, enteredValue, providerKeyLine, providerSettingLine } from '@goodvibes/contracts/provider-settings';
import { AS_TYPED, Field } from './FormField.tsx';
import { resolveProviderDisplayName } from './ModelPicker.tsx';
import { SecretInput } from './SecretInput.tsx';
import type { ProviderEntry } from './settings-sections.ts';

export function ProviderForm({ provider, keyName, onSave, onClose }: {
  readonly provider: ProviderEntry;
  /** The name its key is stored under. */
  readonly keyName: string;
  /** False when it was not saved. null takes one out. */
  readonly onSave: (changes: Readonly<Record<string, string | null>>) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const { settings = [], keyPlace } = provider;
  const isStacked = settings.length > 0 || Boolean(keyPlace?.isVariable);
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({});
  const [isSaving, setSaving] = useState(false);
  const newest = useRef(typed);
  newest.current = typed;
  const changes = changedAccess(keyName, settings, typed);
  const save = async (): Promise<void> => {
    setSaving(true);
    const isSaved = await onSave(changes);
    setSaving(false);
    // Something else may be typed by now.
    if (isSaved && newest.current === typed) onClose();
  };
  const key = (
    <SecretInput
      {...AS_TYPED}
      className="gv-input"
      style={isStacked ? undefined : { flex: '1 1 160px', minWidth: 0 }}
      autoComplete="new-password"
      aria-label={`Key for ${resolveProviderDisplayName(provider)}`}
      placeholder={isStacked ? undefined : 'Stored encrypted'}
      value={typed[keyName] ?? ''}
      onText={(text) => setTyped((now) => ({ ...now, [keyName]: text }))}
    />
  );
  const button = (
    <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || Object.keys(changes).length === 0}>Save</button>
  );
  return (
    <form
      className={isStacked ? 'gv-dest-stack' : 'gv-row-wrap'}
      style={isStacked ? { gap: 8 } : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {isStacked ? <Field label="Key" help={providerKeyLine(provider, keyName)}>{key}</Field> : key}
      {settings.map((setting) => (
        <Field key={setting.key} label={setting.label} help={[setting.help, providerSettingLine(setting)].filter(Boolean).join(' ')}>
          <input
            {...AS_TYPED}
            className="gv-input gv-mono"
            value={typed[setting.key] ?? enteredValue(setting)}
            onChange={({ target }) => setTyped((now) => ({ ...now, [setting.key]: target.value }))}
          />
        </Field>
      ))}
      {isStacked ? <div className="gv-row">{button}</div> : button}
    </form>
  );
}
