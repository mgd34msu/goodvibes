//! Pure-Rust keyboard text buffer used by GPUI views for Composer, Fleet Steer,
//! Diff Inline Comments, Embedded Terminal input, and Command Palette search.

use gpui::KeyDownEvent;

#[derive(Debug, Clone, Default)]
pub struct TextBuffer {
    pub value: String,
    pub cursor: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyAction {
    Ignored,
    Changed,
    Submit,
    Escape,
}

impl TextBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.value.clear();
        self.cursor = 0;
    }

    pub fn set(&mut self, text: impl Into<String>) {
        self.value = text.into();
        self.cursor = self.value.len();
    }

    pub fn push_str(&mut self, text: &str) {
        self.ensure_char_boundary();
        self.value.insert_str(self.cursor, text);
        self.cursor += text.len();
    }

    /// Insert untrusted text (e.g. clipboard paste or IME input), normalizing
    /// CRLF and stripping NUL / control bytes (and collapsing newlines to
    /// spaces when `multiline` is false so pasted lines cannot inject commands
    /// into single-line inputs or the embedded PTY input bar).
    pub fn push_sanitized(&mut self, text: &str, multiline: bool) -> bool {
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        let mut clean = String::with_capacity(normalized.len());
        for c in normalized.chars() {
            if c == '\0' {
                continue;
            }
            if c == '\n' {
                if multiline {
                    clean.push('\n');
                } else {
                    clean.push(' ');
                }
            } else if c == '\t' {
                if multiline {
                    clean.push('\t');
                } else {
                    clean.push(' ');
                }
            } else if !c.is_control() {
                clean.push(c);
            }
        }
        if clean.is_empty() {
            return false;
        }
        self.push_str(&clean);
        true
    }

    pub fn handle_key_down(&mut self, event: &KeyDownEvent, multiline: bool) -> KeyAction {
        let key = event.keystroke.key.as_str();
        let mods = &event.keystroke.modifiers;

        if key == "escape" {
            return KeyAction::Escape;
        }

        if key == "enter" {
            if multiline && mods.shift {
                self.push_str("\n");
                return KeyAction::Changed;
            }
            return KeyAction::Submit;
        }

        if (mods.control || mods.platform) && key == "u" {
            self.clear();
            return KeyAction::Changed;
        }

        if key == "backspace" {
            self.ensure_char_boundary();
            if self.cursor > 0 {
                let prev = self.prev_char_boundary();
                self.value.drain(prev..self.cursor);
                self.cursor = prev;
                return KeyAction::Changed;
            }
            return KeyAction::Ignored;
        }

        if key == "delete" {
            self.ensure_char_boundary();
            if self.cursor < self.value.len() {
                let next = self.next_char_boundary();
                self.value.drain(self.cursor..next);
                return KeyAction::Changed;
            }
            return KeyAction::Ignored;
        }

        if key == "left" {
            self.cursor = self.prev_char_boundary();
            return KeyAction::Changed;
        }
        if key == "right" {
            self.cursor = self.next_char_boundary();
            return KeyAction::Changed;
        }
        if key == "home" {
            self.cursor = 0;
            return KeyAction::Changed;
        }
        if key == "end" {
            self.cursor = self.value.len();
            return KeyAction::Changed;
        }

        if !mods.control && !mods.alt && !mods.platform {
            if let Some(ref ch) = event.keystroke.key_char
                && self.push_sanitized(ch, multiline)
            {
                return KeyAction::Changed;
            }
            if key == "space" {
                self.push_str(" ");
                return KeyAction::Changed;
            }
            if key.len() == 1 {
                let ch = if mods.shift {
                    key.to_uppercase()
                } else {
                    key.to_string()
                };
                self.push_str(&ch);
                return KeyAction::Changed;
            }
        }

        KeyAction::Ignored
    }

    pub fn display_with_caret(&self, placeholder: &str, focused: bool) -> (String, bool) {
        if self.value.is_empty() {
            if focused {
                return ("│".to_string(), false);
            }
            return (placeholder.to_string(), true);
        }
        if !focused {
            return (self.value.clone(), false);
        }
        let idx = self.cursor.min(self.value.len());
        let mut idx = idx;
        while idx > 0 && !self.value.is_char_boundary(idx) {
            idx -= 1;
        }
        let mut rendered = String::with_capacity(self.value.len() + 3);
        rendered.push_str(&self.value[..idx]);
        rendered.push('│');
        rendered.push_str(&self.value[idx..]);
        (rendered, false)
    }

    fn ensure_char_boundary(&mut self) {
        if self.cursor > self.value.len() {
            self.cursor = self.value.len();
        }
        while self.cursor > 0 && !self.value.is_char_boundary(self.cursor) {
            self.cursor -= 1;
        }
    }

    fn prev_char_boundary(&self) -> usize {
        let clamped = self.cursor.min(self.value.len());
        if clamped == 0 {
            return 0;
        }
        let mut i = clamped - 1;
        while i > 0 && !self.value.is_char_boundary(i) {
            i -= 1;
        }
        i
    }

    fn next_char_boundary(&self) -> usize {
        let len = self.value.len();
        if self.cursor >= len {
            return len;
        }
        let mut i = self.cursor + 1;
        while i < len && !self.value.is_char_boundary(i) {
            i += 1;
        }
        i
    }
}
