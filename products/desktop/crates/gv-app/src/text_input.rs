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

        if (mods.control || mods.platform) && key == "a" {
            self.cursor = 0;
            return KeyAction::Changed;
        }

        if (mods.control || mods.platform) && key == "e" {
            self.cursor = self.value.len();
            return KeyAction::Changed;
        }

        if ((mods.control || mods.platform) && key == "w")
            || ((mods.control || mods.alt) && key == "backspace")
        {
            self.ensure_char_boundary();
            if self.cursor > 0 {
                let target = self.prev_word_boundary();
                self.value.drain(target..self.cursor);
                self.cursor = target;
                return KeyAction::Changed;
            }
            return KeyAction::Ignored;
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
                return (format!("│ {placeholder}"), true);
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

    fn prev_word_boundary(&self) -> usize {
        let clamped = self.cursor.min(self.value.len());
        let prefix = &self.value[..clamped];
        let trimmed_end = prefix.trim_end_matches(|c: char| c.is_whitespace()).len();
        let before = &prefix[..trimmed_end];
        before
            .rfind(|c: char| c.is_whitespace() || matches!(c, '/' | ':' | '.' | '-' | '_'))
            .map(|idx| {
                let ch_len = before[idx..].chars().next().map_or(1, char::len_utf8);
                if idx + ch_len == trimmed_end {
                    idx
                } else {
                    idx + ch_len
                }
            })
            .unwrap_or(0)
    }
}

/// Bounded command history for Up/Down recall in the embedded terminal & composer.
#[derive(Debug, Clone, Default)]
pub struct CommandHistory {
    entries: Vec<String>,
    cursor: Option<usize>,
    draft: String,
}

impl CommandHistory {
    pub fn is_browsing(&self) -> bool {
        self.cursor.is_some()
    }

    pub fn reset_cursor(&mut self) {
        self.cursor = None;
        self.draft.clear();
    }

    pub fn push(&mut self, entry: String) {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            return;
        }
        if self.entries.last().map(String::as_str) != Some(trimmed) {
            self.entries.push(trimmed.to_string());
            if self.entries.len() > 64 {
                self.entries.remove(0);
            }
        }
        self.cursor = None;
        self.draft.clear();
    }

    pub fn up(&mut self, current: &str) -> Option<String> {
        if self.entries.is_empty() {
            return None;
        }
        let next_idx = match self.cursor {
            None => {
                self.draft = current.to_string();
                self.entries.len() - 1
            }
            Some(0) => 0,
            Some(i) => i - 1,
        };
        self.cursor = Some(next_idx);
        self.entries.get(next_idx).cloned()
    }

    pub fn down(&mut self) -> Option<String> {
        let idx = self.cursor?;
        if idx + 1 < self.entries.len() {
            self.cursor = Some(idx + 1);
            self.entries.get(idx + 1).cloned()
        } else {
            self.cursor = None;
            Some(std::mem::take(&mut self.draft))
        }
    }
}
