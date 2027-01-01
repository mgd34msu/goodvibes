/** Says that something typed will be lost with the page, as long as that is so. */
import { useState } from 'react';
import { X } from 'lucide-react';
import { useUnkept } from '../lib/large-text-storage.ts';

export function UnsavedTextWarning() {
  const unkept = useUnkept();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  if ([...unkept].every((one) => hidden.has(one))) return null;
  return (
    <div className="gv-toast error" role="alert">
      <span>What you typed can't be stored on this device: there is no room for it, or storing is turned off. Send or save it before you close or reload GoodVibes.</span>
      <button type="button" className="gv-icon-btn" aria-label="Hide" title="Hide" onClick={() => setHidden(new Set([...hidden, ...unkept]))}>
        <X size={13} />
      </button>
    </div>
  );
}
