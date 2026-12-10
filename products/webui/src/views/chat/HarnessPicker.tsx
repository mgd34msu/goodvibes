/**
 * Unobtrusive per-session Harness Selector for the WebUI Chat composer.
 *
 * Lets the user choose GoodVibes Native or any locally discovered ToS-safe CLI
 * harness (Claude Code, Codex, Antigravity agy, OpenCode, ACP) with clear
 * availability badges and binary path hints.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Terminal } from 'lucide-react';
import { useFittedPosition, useOutsidePress } from '../../components/ui/overlay';
import {
  DEFAULT_HARNESS_OPTIONS,
  type HarnessOptionRecord,
  type HostedHarnessSelectionId,
} from '../../lib/goodvibes';

export interface HarnessPickerProps {
  readonly options: readonly HarnessOptionRecord[];
  readonly activeHarness: HostedHarnessSelectionId;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly errorMessage?: string | undefined;
  readonly onSelect: (harness: HostedHarnessSelectionId) => void;
  readonly boxRef?: RefObject<HTMLElement | null>;
}

const COMPACT_LABELS: Readonly<Record<HostedHarnessSelectionId, string>> = {
  native: 'Native',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  muse: 'Muse',
  opencode: 'OpenCode',
  acp: 'ACP',
};

const NATIVE_ONLY_FALLBACK: readonly HarnessOptionRecord[] = [
  DEFAULT_HARNESS_OPTIONS[0]!,
];

export function HarnessPicker({
  options,
  activeHarness,
  pending,
  disabled,
  errorMessage,
  onSelect,
  boxRef,
}: HarnessPickerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  // When harness discovery fails (errorMessage is set and no options loaded),
  // never fall back to DEFAULT_HARNESS_OPTIONS which would falsely label every
  // CLI as "Not installed". Keep Native selectable and show the real error.
  const effectiveActiveHarness: HostedHarnessSelectionId =
    activeHarness === 'antigravity' ? 'native' : activeHarness;
  const items = useMemo(
    () => (options.length > 0 ? options : errorMessage ? NATIVE_ONLY_FALLBACK : DEFAULT_HARNESS_OPTIONS)
      .filter((item) => item.id !== 'antigravity'),
    [options, errorMessage],
  );
  const activeOption = useMemo(
    () => items.find((item) => item.id === effectiveActiveHarness) ?? items[0],
    [items, effectiveActiveHarness],
  );

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  useOutsidePress(
    open,
    useMemo(() => [triggerRef, panelRef], []),
    close,
  );

  // Close the popover automatically whenever the picker becomes disabled (e.g. a turn starts).
  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  // Focus the selected enabled option (or first available option) when opening the listbox.
  useEffect(() => {
    if (!open) return undefined;
    const enabledIndices = items
      .map((item, idx) => (item.available ? idx : -1))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return undefined;
    const selectedIdx = items.findIndex((item) => item.id === effectiveActiveHarness && item.available);
    const targetIdx = selectedIdx >= 0 ? selectedIdx : enabledIndices[0]!;
    const raf = window.requestAnimationFrame(() => {
      optionRefs.current[targetIdx]?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, items, effectiveActiveHarness]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, close]);

  const handleListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      const enabledIndices = items
        .map((item, idx) => (item.available && !pending ? idx : -1))
        .filter((idx) => idx >= 0);
      if (enabledIndices.length === 0) return;

      const currentIdx = optionRefs.current.findIndex((node) => node === document.activeElement);
      const posInEnabled = enabledIndices.indexOf(currentIdx);

      let nextIdx: number | undefined;
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          nextIdx = enabledIndices[(posInEnabled + 1 + enabledIndices.length) % enabledIndices.length];
          break;
        case 'ArrowUp':
          event.preventDefault();
          nextIdx = enabledIndices[
            posInEnabled <= 0 ? enabledIndices.length - 1 : posInEnabled - 1
          ];
          break;
        case 'Home':
          event.preventDefault();
          nextIdx = enabledIndices[0];
          break;
        case 'End':
          event.preventDefault();
          nextIdx = enabledIndices[enabledIndices.length - 1];
          break;
        case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          close();
          triggerRef.current?.focus();
          return;
        default:
          return;
      }

      if (nextIdx !== undefined) {
        optionRefs.current[nextIdx]?.focus();
      }
    },
    [items, pending, close],
  );

  const minHeight = useCallback(() => 180, []);
  const position = useFittedPosition(open, triggerRef, panelRef, {
    clearRef: boxRef,
    minHeight,
    maxHeight: 380,
  });

  const handleChoose = (item: HarnessOptionRecord): void => {
    if (!item.available || pending) return;
    close();
    triggerRef.current?.focus();
    if (item.id !== effectiveActiveHarness) {
      onSelect(item.id);
    }
  };

  const compactLabel = (Object.hasOwn(COMPACT_LABELS, effectiveActiveHarness) ? COMPACT_LABELS[effectiveActiveHarness] : undefined)
    ?? activeOption?.title
    ?? 'Native';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="composer-model-btn harness-picker-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={`Session harness: ${activeOption?.title ?? compactLabel}`}
        title={
          activeOption?.binaryPath
            ? `Harness: ${activeOption.title} (${activeOption.binaryPath})`
            : `Harness: ${activeOption?.title ?? compactLabel}`
        }
        data-active-harness={effectiveActiveHarness}
        data-pending={pending ? 'true' : undefined}
        disabled={disabled || pending}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (!open && !disabled && !pending && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Terminal size={14} aria-hidden="true" className="harness-picker-btn__icon" />
        <span className="composer-model-label">{compactLabel}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={panelRef}
          id={listboxId}
          role="listbox"
          aria-label="Choose session harness"
          className="glass gv-popover harness-picker"
          data-gv-layer=""
          data-side={position?.side}
          onKeyDown={handleListKeyDown}
          style={position
            ? {
                top: position.top ?? 'auto',
                bottom: position.bottom ?? 'auto',
                left: position.left,
                maxHeight: `${position.maxHeight}px`,
              } as CSSProperties
            : { top: -9999, left: -9999 }}
        >
          <div className="harness-picker__header">
            <span className="harness-picker__heading">Session harness</span>
            <span className="harness-picker__sub">Runs turns for this session</span>
          </div>
          {errorMessage && (
            <div className="composer-error harness-picker__error" role="alert">
              Could not load installed harnesses: {errorMessage}
            </div>
          )}
          <div className="harness-picker__list">
            {items.map((item, idx) => {
              const selected = item.id === effectiveActiveHarness;
              return (
                <button
                  key={item.id}
                  ref={(node) => { optionRefs.current[idx] = node; }}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={!item.available || pending}
                  className="harness-picker__row"
                  data-selected={selected ? 'true' : undefined}
                  data-available={item.available ? 'true' : 'false'}
                  onClick={() => handleChoose(item)}
                >
                  <span className="harness-picker__check" aria-hidden="true">
                    {selected && <Check size={14} />}
                  </span>
                  <span className="harness-picker__body">
                    <span className="harness-picker__top">
                      <span className="harness-picker__name">{item.title}</span>
                      <span
                        className="harness-picker__badge"
                        data-available={item.available ? 'true' : 'false'}
                      >
                        {item.id === 'native' ? 'Built-in' : item.available ? 'Available' : 'Not installed'}
                      </span>
                    </span>
                    {(item.binaryPath || item.setupNote) && (
                      <span className="harness-picker__detail" title={item.binaryPath ?? item.setupNote}>
                        {item.binaryPath ?? item.setupNote}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
