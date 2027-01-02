import { readPrivateJson, writePrivateJsonAtomic } from '../private-state-file.ts';
import { keyNamed, shortcutKey } from './keyboard.ts';
import { segmentGraphemes } from './width.ts';
import {
  buildTuiShortcutSections,
  MODAL_KEY_CONTEXTS,
  type GeneratedShortcutSection,
} from './modal-key-contexts.ts';

export {
  buildTuiShortcutSections,
  MODAL_KEY_CONTEXTS,
  type GeneratedShortcutSection,
};

/**
 * Rebindable `KeybindingsManager` (leader sequences, context scopes, navigation translation,
 * conflict detection, atomic `keybindings.json` persistence) and Emacs `KillRing` with Unicode
 * word boundaries.
 */

export interface KeyCombo {
  readonly key: string; // normalized lowercase key name ('k', 'tab', 'return', 'escape', 'f2', 'up', ...)
  readonly ctrl?: boolean | undefined;
  readonly shift?: boolean | undefined;
  readonly alt?: boolean | undefined;
  readonly leader?: boolean | undefined;
}

export interface KeyActionSpec {
  readonly id: string;
  readonly label: string;
  readonly defaultBindings: readonly string[];
  readonly scope?: string | undefined; // mutually exclusive state scope within a context
}

export interface KeyContext {
  readonly id: string;
  readonly title: string;
  readonly global?: boolean | undefined;
  readonly actions: readonly KeyActionSpec[];
}

export interface KeyConflict {
  readonly comboLabel: string;
  readonly actions: readonly string[];
  readonly winner: string;
  readonly sentence: string;
}

export type NavigationAction = 'next-field' | 'choose' | 'back' | 'move-up' | 'move-down' | 'move-left' | 'move-right';

export function normalizeKeyCombo(combo: KeyCombo): string {
  const parts: string[] = [];
  if (combo.leader) parts.push('L');
  if (combo.ctrl) parts.push('C');
  if (combo.alt) parts.push('A');
  if (combo.shift) parts.push('S');
  parts.push(combo.key.toLowerCase());
  return parts.join('|');
}

interface PressedKey {
  readonly name: string;
  readonly ctrl?: boolean | undefined;
  readonly alt?: boolean | undefined;
  readonly shift?: boolean | undefined;
}

/** The bindings that a pressed key can be meant by, the closest first: a capital letter is also the letter itself. */
function combosPressed({ name, ctrl, alt, shift }: PressedKey, leader: boolean): readonly string[] {
  const key = name === ' ' ? 'space' : leader ? shortcutKey(name) : name.toLowerCase();
  const isCapital = name.length === 1 && name !== name.toLowerCase();
  const combo = { key, ctrl, alt, leader };
  return isCapital && !shift
    ? [normalizeKeyCombo({ ...combo, shift: true }), normalizeKeyCombo(combo)]
    : [normalizeKeyCombo({ ...combo, shift })];
}

/**
 * Parse human-readable keybinding text (`ctrl+k`, `F5`, `shift+tab`, `leader m`, `Ctrl+G M`).
 * Null for what no terminal sends as that key.
 */
export function parseKeyText(raw: string): KeyCombo | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  let leader = false;
  let body = trimmed;
  if (body.startsWith('leader ')) {
    leader = true;
    body = body.slice('leader '.length).trim();
  } else if (/^ctrl\+g\s+/.test(body)) {
    leader = true;
    body = body.replace(/^ctrl\+g\s+/, '').trim();
  }
  if (!body) return null;

  const tokens = body.split('+').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  const keyParts: string[] = [];
  for (const tok of tokens) {
    if (tok === 'ctrl' || tok === 'control') ctrl = true;
    else if (tok === 'alt' || tok === 'meta' || tok === 'opt' || tok === 'option') alt = true;
    else if (tok === 'shift') shift = true;
    else if (tok === 'backtab') {
      shift = true;
      keyParts.push('tab');
    } else keyParts.push(tok);
  }
  const name = keyParts.length === 1 ? keyNamed(keyParts[0]!) : undefined;
  if (name === undefined) return null;
  // Shift and a digit or sign is another sign, which depends on the keyboard
  if (shift && !ctrl && !alt && name.length === 1 && name === name.toUpperCase()) return null;
  return {
    key: ctrl || alt || leader ? shortcutKey(name) : name,
    ...(ctrl ? { ctrl: true } : {}),
    ...(alt ? { alt: true } : {}),
    ...(shift ? { shift: true } : {}),
    ...(leader ? { leader: true } : {}),
  };
}

const isOverSsh = Boolean(process.env['SSH_CONNECTION'] || process.env['SSH_TTY']);
/** iTerm, which only runs on a Mac, says its name to the other computer too. */
const isMacKeyboard = isOverSsh ? process.env['LC_TERMINAL'] === 'iTerm2' : process.platform === 'darwin';
/** What the Alt key is called on the keyboard in front of the person. */
export const ALT_KEY = isMacKeyboard ? 'Option' : 'Alt';
/** Over SSH nothing else tells which keyboard that is. The lists of the keys say then what the key is called on a Mac. */
export const isKeyboardUnknown = isOverSsh && !isMacKeyboard;

export function formatKeyCombo(combo: KeyCombo): string {
  const parts: string[] = [];
  if (combo.ctrl) parts.push('Ctrl');
  if (combo.alt) parts.push(ALT_KEY);
  if (combo.shift) parts.push('Shift');
  const k = combo.key === 'return' ? 'Enter' : combo.key === 'escape' ? 'Esc' : combo.key.length === 1 ? combo.key.toUpperCase() : combo.key;
  parts.push(k);
  const chord = parts.join('+');
  return combo.leader ? `Leader ${chord}` : chord;
}

const DEFAULT_NAV_ACTIONS: readonly KeyActionSpec[] = [
  { id: 'nav.next-field', label: 'Next field', defaultBindings: ['tab'] },
  { id: 'nav.choose', label: 'Choose / Confirm', defaultBindings: ['enter'] },
  { id: 'nav.back', label: 'Back / Cancel', defaultBindings: ['escape'] },
  { id: 'nav.move-up', label: 'Move up', defaultBindings: ['up'] },
  { id: 'nav.move-down', label: 'Move down', defaultBindings: ['down'] },
  { id: 'nav.move-left', label: 'Move left', defaultBindings: ['left'] },
  { id: 'nav.move-right', label: 'Move right', defaultBindings: ['right'] },
];

export const DEFAULT_GLOBAL_KEY_CONTEXT: KeyContext = {
  id: 'global',
  title: 'Global & Navigation',
  global: true,
  actions: [
    { id: 'leader', label: 'First key of two', defaultBindings: ['ctrl+g'] },
    { id: 'editor.open', label: 'Write in your editor', defaultBindings: ['leader e', 'alt+e'] },
    { id: 'modal.models', label: 'Open Models', defaultBindings: ['leader m'] },
    { id: 'modal.diff', label: 'Open Changes', defaultBindings: ['leader d'] },
    { id: 'modal.context', label: 'Open What the Model Reads', defaultBindings: ['leader c'] },
    { id: 'modal.bookmarks', label: 'Open Bookmarks', defaultBindings: ['leader b'] },
    { id: 'modal.mcp', label: 'Open MCP Servers', defaultBindings: ['leader p'] },
    { id: 'modal.setup', label: 'Open Setup', defaultBindings: ['leader s'] },
    { id: 'palette.open', label: 'Search the screens and actions', defaultBindings: ['ctrl+k', 'ctrl+p'] },
    { id: 'history.search', label: 'Search what you wrote before', defaultBindings: ['ctrl+r'] },
    { id: 'transcript.search', label: 'Search in this chat', defaultBindings: ['ctrl+f'] },
    { id: 'mode.cycle', label: 'Next autonomy level', defaultBindings: ['shift+tab'] },
    { id: 'fleet.toggle', label: 'Show or hide the fleet', defaultBindings: ['f2', 'ctrl+o'] },
    { id: 'work-tree.focus', label: 'Go into the steps of the replies', defaultBindings: ['alt+up'] },
    { id: 'composer.kill-to-start', label: 'Cut to the start of the line', defaultBindings: ['ctrl+u'] },
    { id: 'composer.kill-word-back', label: 'Cut the word before', defaultBindings: ['ctrl+w'] },
    { id: 'composer.kill-word-forward', label: 'Cut the word after', defaultBindings: ['alt+d'] },
    { id: 'composer.kill-line', label: 'Cut to the end of the line', defaultBindings: ['alt+k'] },
    { id: 'composer.yank', label: 'Put back what was cut', defaultBindings: ['ctrl+y'] },
    { id: 'composer.yank-pop', label: 'Put back what was cut before that', defaultBindings: ['alt+y'] },
    ...DEFAULT_NAV_ACTIONS,
  ],
};

export class KeybindingsManager {
  private readonly contexts = new Map<string, KeyContext>();
  private readonly overrides = new Map<string, readonly string[]>();
  private readonly notTaken: string[] = [];
  /** What `combosOf` has worked out. Emptied whenever a context or a binding changes. */
  private readonly combos = new Map<string, readonly string[]>();
  private leaderPending = false;

  constructor(readonly filePath?: string | undefined) {
    this.registerContext(DEFAULT_GLOBAL_KEY_CONTEXT);
    for (const ctx of MODAL_KEY_CONTEXTS) {
      this.registerContext(ctx);
    }
    if (filePath) this.load(filePath);
  }

  getRegisteredContextIds(): readonly string[] {
    return [...this.contexts.keys()];
  }

  isLeaderPending(): boolean {
    return this.leaderPending;
  }

  cancelLeader(): void {
    this.leaderPending = false;
  }

  registerContext(context: KeyContext): void {
    this.contexts.set(context.id, context);
    this.combos.clear();
  }

  /** Takes the keys of the user's own file. What can't be used of it is among the `problems`. */
  private load(filePath: string): void {
    const { value = {}, problem } = readPrivateJson(filePath, (file) => {
      const { version, overrides } = (file ?? {}) as { readonly version?: unknown; readonly overrides?: unknown };
      return version === 1 && overrides !== null && typeof overrides === 'object' ? overrides as Record<string, unknown> : undefined;
    });
    if (problem !== undefined) this.notTaken.push(`${filePath} can't be read, so every action has its usual key: ${problem}.`);
    const fixed = new Set(MODAL_KEY_CONTEXTS.flatMap(({ actions }) => actions.map(({ id }) => id)));
    for (const [id, given] of Object.entries(value)) {
      if (fixed.has(id)) {
        this.notTaken.push(`keybindings.json can't change "${id}": inside a screen the keys stay as they are.`);
        continue;
      }
      const keys: readonly unknown[] = Array.isArray(given) ? given : [given];
      const isKey = (key: unknown): boolean => ['string', 'number'].includes(typeof key) && parseKeyText(String(key)) !== null;
      const usable = keys.filter(isKey).map(String);
      const bad = keys.filter((key) => !isKey(key)).map((key) => (typeof key === 'string' ? key : JSON.stringify(key)));
      this.notTaken.push(...bad.map((key) => `keybindings.json gives "${id}" the key "${key}", which can't be used.`));
      // An empty list takes the action its key
      if (usable.length > 0 || bad.length === 0) this.overrides.set(id, usable);
    }
  }

  /** What is said of the user's own keys: what can't be used of them, and which ones do two things. */
  problems(): readonly string[] {
    const known = new Set([...this.contexts.values()].flatMap(({ actions }) => actions.map(({ id }) => id)));
    const unknown = [...this.overrides.keys()].filter((id) => !known.has(id));
    return [
      ...this.notTaken,
      ...unknown.map((id) => `keybindings.json has a key for "${id}", which is no action.`),
      ...this.getConflicts().map(({ sentence }) => sentence),
    ];
  }

  save(): void {
    if (!this.filePath) return;
    const obj: Record<string, readonly string[]> = {};
    for (const [k, v] of this.overrides.entries()) obj[k] = v;
    writePrivateJsonAtomic(this.filePath, `${JSON.stringify({ version: 1, overrides: obj }, null, 2)}\n`, 'keybindings');
  }

  /** Rebind an action (persists unrecognized context keys in `overrides` for lazy contexts). */
  setBinding(actionId: string, bindings: readonly string[]): void {
    const valid = bindings.filter((b) => parseKeyText(b) !== null);
    this.overrides.set(actionId, valid);
    this.combos.clear();
    this.save();
  }

  resetBinding(actionId: string): void {
    this.overrides.delete(actionId);
    this.combos.clear();
    this.save();
  }

  getBindings(actionId: string): readonly string[] {
    if (this.overrides.has(actionId)) return this.overrides.get(actionId)!;
    for (const ctx of this.contexts.values()) {
      const found = ctx.actions.find((a) => a.id === actionId);
      if (found) return found.defaultBindings;
    }
    return [];
  }

  /** Resolve a raw incoming key event against active contexts (handling leader prefix state). */
  resolve(
    key: PressedKey,
    activeContextIds: readonly string[] = ['global'],
    activeScope?: string,
  ): string | null {
    const isAfterLeader = this.leaderPending;
    const matched = this.match(key, isAfterLeader, activeContextIds, activeScope);
    this.leaderPending = !isAfterLeader && matched === 'leader';
    return matched;
  }

  private match(key: PressedKey, isAfterLeader: boolean, activeContextIds: readonly string[], activeScope?: string): string | null {
    for (const combo of combosPressed(key, isAfterLeader)) {
      const matched = this.matchNormalized(combo, activeContextIds, activeScope);
      if (matched !== null) return matched;
    }
    return null;
  }

  private matchNormalized(norm: string, activeContextIds: readonly string[], activeScope?: string): string | null {
    // Check non-global active contexts first, then global contexts
    const ordered: KeyContext[] = [];
    for (const id of activeContextIds) {
      const ctx = this.contexts.get(id);
      if (ctx && !ctx.global) ordered.push(ctx);
    }
    for (const ctx of this.contexts.values()) {
      if (ctx.global && !ordered.includes(ctx)) ordered.push(ctx);
    }

    for (const ctx of ordered) {
      for (const action of ctx.actions) {
        if (action.scope && action.scope !== activeScope) continue;
        if (this.combosOf(action.id).includes(norm)) return action.id;
      }
    }
    return null;
  }

  /** The bindings of an action as `normalizeKeyCombo` gives them. Every key is compared with all of them, up to three times. */
  private combosOf(actionId: string): readonly string[] {
    const known = this.combos.get(actionId);
    if (known) return known;
    const combos = this.getBindings(actionId).flatMap((raw) => {
      const parsed = parseKeyText(raw);
      return parsed ? [normalizeKeyCombo(parsed)] : [];
    });
    this.combos.set(actionId, combos);
    return combos;
  }

  /** Whether a key is bound to `actionId`, leaving a pending leader chord as it is. */
  isBoundTo(key: PressedKey, actionId: string): boolean {
    return !this.leaderPending && this.match(key, false, ['global', 'composer']) === actionId;
  }

  /** Translate navigation keys honoring user rebindings (and suppressing shadowed nav keys). */
  translateNavigation(key: PressedKey, activeContextIds: readonly string[] = ['global']): NavigationAction | null {
    const matched = this.match(key, false, activeContextIds);
    if (!matched || !matched.startsWith('nav.')) return null;
    return matched.slice(4) as NavigationAction;
  }

  private labelOf(actionId: string): string {
    return [...this.contexts.values()].flatMap(({ actions }) => actions).find(({ id }) => id === actionId)?.label ?? actionId;
  }

  /** Detect overlapping keybindings within global or same-context/same-scope catalogs. */
  getConflicts(): readonly KeyConflict[] {
    const byBucket = new Map<string, { readonly combo: KeyCombo; readonly actions: string[] }>();
    for (const ctx of this.contexts.values()) {
      for (const action of ctx.actions) {
        const bucketPrefix = ctx.global ? 'global' : `${ctx.id}:${action.scope ?? '*'}`;
        for (const raw of this.getBindings(action.id)) {
          const parsed = parseKeyText(raw);
          if (!parsed) continue;
          const key = `${bucketPrefix}::${normalizeKeyCombo(parsed)}`;
          let entry = byBucket.get(key);
          if (!entry) {
            entry = { combo: parsed, actions: [] };
            byBucket.set(key, entry);
          }
          if (!entry.actions.includes(action.id)) entry.actions.push(action.id);
        }
      }
    }
    const conflicts: KeyConflict[] = [];
    for (const entry of byBucket.values()) {
      if (entry.actions.length > 1) {
        const label = formatKeyCombo(entry.combo);
        const [winner, ...others] = entry.actions;
        const named = (ids: readonly string[]): string => ids.map((id) => `"${this.labelOf(id)}"`).join(' and ');
        conflicts.push({
          comboLabel: label,
          actions: entry.actions,
          winner: winner!,
          sentence: `${label} does ${named([winner!])}, but is also the key of ${named(others)}.`,
        });
      }
    }
    return conflicts;
  }
}

export const KILL_RING_MAX = 32;
const WORD_CHAR_RE = /^[\p{L}\p{N}\p{M}_]/u;

interface GraphemeSpan {
  readonly start: number;
  readonly end: number;
  readonly seg: string;
}

function buildGraphemeSpans(text: string): GraphemeSpan[] {
  const segs = segmentGraphemes(text);
  const spans: GraphemeSpan[] = [];
  let offset = 0;
  for (const seg of segs) {
    const end = offset + seg.length;
    spans.push({ start: offset, end, seg });
    offset = end;
  }
  return spans;
}

export function wordBoundaryBack(text: string, cursor: number): number {
  const clamped = Math.max(0, Math.min(text.length, cursor));
  if (clamped <= 0) return 0;
  const spans = buildGraphemeSpans(text);
  // Find the index of the first grapheme ending >= clamped; if cursor sits strictly inside a
  // grapheme, step back starting from that grapheme so we never split a combining cluster.
  let idx = spans.length;
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i]!;
    if (clamped <= s.start) {
      idx = i;
      break;
    }
    if (clamped < s.end) {
      idx = i + 1;
      break;
    }
  }
  while (idx > 0 && !WORD_CHAR_RE.test(spans[idx - 1]!.seg)) {
    idx -= 1;
  }
  while (idx > 0 && WORD_CHAR_RE.test(spans[idx - 1]!.seg)) {
    idx -= 1;
  }
  return idx < spans.length ? spans[idx]!.start : text.length;
}

export function wordBoundaryForward(text: string, cursor: number): number {
  const clamped = Math.max(0, Math.min(text.length, cursor));
  if (clamped >= text.length) return text.length;
  const spans = buildGraphemeSpans(text);
  // Find the grapheme containing or starting at clamped so we always move on cluster boundaries.
  let idx = spans.length;
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i]!;
    if (clamped < s.end) {
      idx = i;
      break;
    }
  }
  while (idx < spans.length && !WORD_CHAR_RE.test(spans[idx]!.seg)) {
    idx += 1;
  }
  while (idx < spans.length && WORD_CHAR_RE.test(spans[idx]!.seg)) {
    idx += 1;
  }
  return idx < spans.length ? spans[idx]!.start : text.length;
}

/**
 * Emacs-compatible KillRing (`KILL_RING_MAX = 32`) supporting `push`, `yank`, and `yankPop`.
 */
export class KillRing {
  private readonly entries: string[] = [];
  private yankPointer = 0;
  private lastActionWasYank = false;
  private lastYankSpan: { readonly start: number; readonly length: number } | null = null;

  size(): number {
    return this.entries.length;
  }

  peek(): string | undefined {
    return this.entries[0];
  }

  /** Whether this text can be put back with one of the entries. */
  holds(text: string): boolean {
    return this.entries.some((entry) => entry.includes(text));
  }

  push(text: string): void {
    if (!text) return;
    this.entries.unshift(text);
    if (this.entries.length > KILL_RING_MAX) {
      this.entries.length = KILL_RING_MAX;
    }
    this.yankPointer = 0;
    this.lastActionWasYank = false;
    this.lastYankSpan = null;
  }

  yank(insertOffset = 0): string | undefined {
    if (this.entries.length === 0) return undefined;
    const text = this.entries[this.yankPointer]!;
    this.lastActionWasYank = true;
    this.lastYankSpan = { start: insertOffset, length: text.length };
    return text;
  }

  yankPop(): { readonly text: string; readonly replaceStart: number; readonly replaceLength: number } | undefined {
    if (!this.lastActionWasYank || !this.lastYankSpan || this.entries.length === 0) return undefined;
    this.yankPointer = (this.yankPointer + 1) % this.entries.length;
    const text = this.entries[this.yankPointer]!;
    const prev = this.lastYankSpan;
    this.lastYankSpan = { start: prev.start, length: text.length };
    return { text, replaceStart: prev.start, replaceLength: prev.length };
  }

  clearYankState(): void {
    this.lastActionWasYank = false;
    this.lastYankSpan = null;
  }
}
