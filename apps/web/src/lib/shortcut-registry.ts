export type ShortcutScope = 'global' | 'chat' | 'modal' | 'approval';
export type ShortcutCategory = 'Navigation' | 'Conversation' | 'Windows and panels' | 'Approvals';

export interface ShortcutChord {
  readonly key: string;
  readonly mod?: boolean | undefined;
  readonly alt?: boolean | undefined;
  readonly shift?: boolean | undefined;
}

export interface ShortcutSpec {
  readonly id: string;
  readonly scope: ShortcutScope;
  readonly chords: readonly ShortcutChord[];
  readonly displayKeys: string;
  readonly description: string;
  readonly category: ShortcutCategory;
  readonly allowInEditable: boolean;
  readonly allowInTerminal: boolean;
}

export interface ShortcutKeyInput {
  readonly key: string;
  readonly code?: string | undefined;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

export interface ShortcutCollision {
  readonly chordKey: string;
  readonly scope: ShortcutScope;
  readonly specA: string;
  readonly specB: string;
}

export const TERMINAL_SURFACE_SELECTOR = '.gv-xterm-host, [data-terminal-surface="true"]';

/**
 * Single declarative source of truth for every keyboard shortcut across the WebUI.
 * Both runtime dispatch (`keyboard-shortcut-guards.ts`) and `ShortcutsModal` read from this table.
 */
export const SHORTCUT_REGISTRY: readonly ShortcutSpec[] = [
  {
    id: 'palette',
    scope: 'global',
    chords: [
      { key: 'k', mod: true },
      { key: 'p', mod: true },
    ],
    displayKeys: 'Ctrl/Cmd + K / P',
    description: 'Find an action, or search all chats',
    category: 'Navigation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'inspector',
    scope: 'global',
    chords: [{ key: 'j', mod: true }],
    displayKeys: 'Ctrl/Cmd + J',
    description: 'Show or hide the side panel (fleet, changes, terminal, preview)',
    category: 'Windows and panels',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'new_chat',
    scope: 'global',
    chords: [{ key: 'n', alt: true }],
    displayKeys: 'Alt + N',
    description: 'New chat',
    category: 'Conversation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'artifacts',
    scope: 'global',
    chords: [{ key: 'a', mod: true, shift: true }],
    displayKeys: 'Ctrl/Cmd + Shift + A',
    description: 'Files of this chat',
    category: 'Windows and panels',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'chat_search',
    scope: 'chat',
    chords: [{ key: 'f', mod: true }],
    displayKeys: 'Ctrl/Cmd + F',
    description: 'Search in this chat',
    category: 'Conversation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'sidebar',
    scope: 'global',
    chords: [{ key: 'b', mod: true }],
    displayKeys: 'Ctrl/Cmd + B',
    description: 'Show or hide the list of chats',
    category: 'Navigation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'settings',
    scope: 'global',
    chords: [{ key: ',', mod: true }],
    displayKeys: 'Ctrl/Cmd + ,',
    description: 'Settings',
    category: 'Windows and panels',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'steer_turn',
    scope: 'chat',
    chords: [{ key: 'enter', mod: true }],
    displayKeys: 'Ctrl/Cmd + Enter',
    description: 'Send into the running reply at once',
    category: 'Conversation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'thinking_level',
    scope: 'chat',
    chords: [
      { key: 'arrowup', alt: true },
      { key: 'arrowdown', alt: true },
    ],
    displayKeys: 'Alt + ↑ / ↓',
    description: 'More or less thinking, for an outside program',
    category: 'Conversation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'approval_resolve',
    scope: 'approval',
    chords: [
      { key: 'y' },
      { key: 'a' },
      { key: 'w' },
      { key: 'n' },
    ],
    displayKeys: 'y / a / w / n',
    description: 'Answer what the agent asks: once, in this chat, in this project, no',
    category: 'Approvals',
    allowInEditable: false,
    allowInTerminal: false,
  },
  {
    id: 'composer_send',
    scope: 'chat',
    chords: [
      { key: 'enter' },
      { key: 'enter', shift: true },
    ],
    displayKeys: 'Enter / Shift+Enter',
    description: 'Send, or put in the queue while a reply runs / new line (on a touch keyboard, Enter is a new line)',
    category: 'Conversation',
    allowInEditable: true,
    allowInTerminal: false,
  },
  {
    id: 'escape',
    scope: 'modal',
    chords: [{ key: 'escape' }],
    displayKeys: 'Esc',
    description: 'Close a window, or stop the reply',
    category: 'Windows and panels',
    allowInEditable: false,
    allowInTerminal: false,
  },
  {
    id: 'shortcuts',
    scope: 'global',
    chords: [{ key: '?' }],
    displayKeys: '?',
    description: 'This list',
    category: 'Windows and panels',
    allowInEditable: false,
    allowInTerminal: false,
  },
];

export function formatChordSignature(chord: ShortcutChord): string {
  const parts: string[] = [];
  if (chord.mod) parts.push('mod');
  if (chord.alt) parts.push('alt');
  if (chord.shift) parts.push('shift');
  parts.push(chord.key.toLowerCase());
  return parts.join('+');
}

function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  if (a === b) return true;
  if (a === 'global' || b === 'global') return true;
  if ((a === 'chat' && b === 'approval') || (a === 'approval' && b === 'chat')) return true;
  return false;
}

/**
 * Validates that no two shortcut specs in overlapping scopes claim the same chord.
 */
export function findShortcutCollisions(
  specs: readonly ShortcutSpec[] = SHORTCUT_REGISTRY,
): ShortcutCollision[] {
  const collisions: ShortcutCollision[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const a = specs[i]!;
    for (let j = i + 1; j < specs.length; j += 1) {
      const b = specs[j]!;
      if (!scopesOverlap(a.scope, b.scope)) continue;
      const bSigs = new Set(b.chords.map(formatChordSignature));
      for (const chord of a.chords) {
        const sig = formatChordSignature(chord);
        if (bSigs.has(sig)) {
          collisions.push({
            chordKey: sig,
            scope: a.scope === 'global' ? b.scope : a.scope,
            specA: a.id,
            specB: b.id,
          });
        }
      }
    }
  }
  return collisions;
}

/** With Option held, a key of a Mac writes a sign of its own, such as `ń` or `‘`, or the beginning of one: `Dead`. */
const isOptionKey = (key: string): boolean => key === 'Dead' || key > '\x7f';

export function matchesShortcutChord(input: ShortcutKeyInput, chord: ShortcutChord): boolean {
  const targetKey = chord.key.toLowerCase();
  // Otherwise the letter counts, wherever a keyboard has it.
  const isKey = chord.alt && isOptionKey(input.key)
    ? input.code === `Key${targetKey.toUpperCase()}`
    : input.key.toLowerCase() === targetKey;
  if (!isKey) return false;

  const hasMod = input.ctrlKey || input.metaKey;
  if (Boolean(chord.mod) !== hasMod) return false;
  if (Boolean(chord.alt) !== input.altKey) return false;

  // `?` naturally carries `shiftKey: true` on US keyboards; don't reject shift for shifted punctuation keys
  if (targetKey !== '?') {
    if (chord.shift !== undefined) {
      if (chord.shift !== input.shiftKey) return false;
    } else if (chord.mod && input.shiftKey && targetKey !== 'enter') {
      // Allow e.g. Ctrl+K / Ctrl+Shift+K only when shift isn't claimed by another spec;
      // keep existing Ctrl+Shift+A distinct from Ctrl+A by rejecting shift unless specified or non-colliding.
      return false;
    }
  }

  return true;
}

export function findMatchingShortcut(
  input: ShortcutKeyInput,
  options: {
    readonly scope: ShortcutScope;
    readonly inEditable: boolean;
    readonly inTerminal: boolean;
  },
): ShortcutSpec | null {
  for (const spec of SHORTCUT_REGISTRY) {
    if (spec.scope !== options.scope) continue;
    if (options.inTerminal && !spec.allowInTerminal) continue;
    if (options.inEditable && !spec.allowInEditable) continue;
    if (spec.chords.some((chord) => matchesShortcutChord(input, chord))) {
      return spec;
    }
  }
  return null;
}
