//! Native embedded PTY terminal (`portable-pty` + `vte`) bound per project /
//! worktree for GoodVibes Desktop.
//!
//! Spawns the user's explicit interactive shell inside a real OS pseudo-terminal,
//! parses VT escape sequences cleanly via `vte::Parser` into a bounded scrollback
//! buffer (zero raw escape injection), cleans up child processes on `Drop`, and
//! supports sending sanitized terminal output into the active GoodVibes composer.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use gv_markdown::sanitize_ansi_fixed_point;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use vte::{Params, Parser, Perform};

const MAX_SCROLLBACK_LINES: usize = 1000;
const MAX_LINE_CHARS: usize = 2000;

struct TerminalBuffer {
    lines: VecDeque<String>,
    current: String,
    cursor_col: usize,
    alive: bool,
}

impl TerminalBuffer {
    fn new() -> Self {
        Self {
            lines: VecDeque::with_capacity(256),
            current: String::new(),
            cursor_col: 0,
            alive: true,
        }
    }

    fn push_newline(&mut self) {
        let finished = std::mem::take(&mut self.current);
        self.lines.push_back(finished);
        while self.lines.len() > MAX_SCROLLBACK_LINES {
            self.lines.pop_front();
        }
        self.cursor_col = 0;
    }

    fn snapshot(&self, max_lines: usize) -> Vec<String> {
        let total = self.lines.len();
        let skip = total.saturating_sub(max_lines.saturating_sub(1));
        let mut out: Vec<String> = self.lines.iter().skip(skip).cloned().collect();
        if !self.current.is_empty() || out.is_empty() {
            out.push(self.current.clone());
        }
        out
    }
}

struct VteSink<'a> {
    buf: &'a mut TerminalBuffer,
}

impl Perform for VteSink<'_> {
    fn print(&mut self, c: char) {
        if self.buf.current.len() >= MAX_LINE_CHARS {
            return;
        }
        if self.buf.cursor_col >= self.buf.current.chars().count() {
            self.buf.current.push(c);
        } else {
            let mut chars: Vec<char> = self.buf.current.chars().collect();
            if self.buf.cursor_col < chars.len() {
                chars[self.buf.cursor_col] = c;
            }
            self.buf.current = chars.into_iter().collect();
        }
        self.buf.cursor_col += 1;
    }

    fn execute(&mut self, byte: u8) {
        match byte {
            b'\n' => self.buf.push_newline(),
            b'\r' => self.buf.cursor_col = 0,
            0x08 => {
                if self.buf.cursor_col > 0 {
                    self.buf.cursor_col -= 1;
                    self.buf.current.pop();
                }
            }
            b'\t' => {
                for _ in 0..4 {
                    self.print(' ');
                }
            }
            _ => {}
        }
    }

    fn csi_dispatch(&mut self, _params: &Params, _intermediates: &[u8], _ignore: bool, action: char) {
        if action == 'K' {
            let keep: String = self.buf.current.chars().take(self.buf.cursor_col).collect();
            self.buf.current = keep;
        } else if action == 'J' {
            self.buf.lines.clear();
            self.buf.current.clear();
            self.buf.cursor_col = 0;
        }
    }
}

pub struct EmbeddedPty {
    cwd: PathBuf,
    buffer: Arc<Mutex<TerminalBuffer>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

impl Drop for EmbeddedPty {
    fn drop(&mut self) {
        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }
    }
}

impl EmbeddedPty {
    /// Spawn a native interactive shell bound to `cwd`.
    pub fn spawn(cwd: &Path, rows: u16, cols: u16) -> Result<Self, String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(8),
                cols: cols.max(40),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("failed to open PTY: {e}"))?;

        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if cfg!(windows) {
                    "powershell.exe".to_string()
                } else {
                    "/bin/sh".to_string()
                }
            });

        let mut cmd = CommandBuilder::new(shell);
        cmd.cwd(cwd);
        cmd.env("TERM", "xterm-256color");

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("failed to spawn shell in PTY: {e}"))?;
        drop(pair.slave);
        let killer = child.clone_killer();

        let mut reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed to clone PTY reader: {e}"));
            }
        };
        let writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed to acquire PTY writer: {e}"));
            }
        };

        let buffer = Arc::new(Mutex::new(TerminalBuffer::new()));
        let reader_buf = Arc::clone(&buffer);

        let spawn_res = thread::Builder::new().name("gv-pty-reader".into()).spawn(move || {
            let mut parser = Parser::new();
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = reader_buf.lock() {
                            let mut sink = VteSink { buf: &mut guard };
                            parser.advance(&mut sink, &chunk[..n]);
                        }
                    }
                }
            }
            let _ = child.wait();
            if let Ok(mut guard) = reader_buf.lock() {
                guard.alive = false;
            }
        });

        if let Err(e) = spawn_res {
            let mut killer_box = killer;
            let _ = killer_box.kill();
            return Err(format!("failed to spawn PTY reader thread: {e}"));
        }

        Ok(Self {
            cwd: cwd.to_path_buf(),
            buffer,
            writer: Arc::new(Mutex::new(writer)),
            master: Arc::new(Mutex::new(pair.master)),
            killer: Mutex::new(killer),
        })
    }

    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    pub fn is_alive(&self) -> bool {
        self.buffer.lock().map(|b| b.alive).unwrap_or(false)
    }

    pub fn write_command(&self, cmd: &str) -> Result<(), String> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| "PTY writer lock poisoned".to_string())?;
        guard
            .write_all(cmd.as_bytes())
            .and_then(|_| guard.write_all(b"\n"))
            .and_then(|_| guard.flush())
            .map_err(|e| format!("failed to write to PTY: {e}"))
    }

    /// Write raw control bytes or keystrokes directly to the PTY without appending a newline.
    pub fn write_raw(&self, data: &str) -> Result<(), String> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| "PTY writer lock poisoned".to_string())?;
        guard
            .write_all(data.as_bytes())
            .and_then(|_| guard.flush())
            .map_err(|e| format!("failed to write to PTY: {e}"))
    }

    /// Clear buffered scrollback lines in the local terminal ring buffer.
    pub fn clear_scrollback(&self) {
        if let Ok(mut guard) = self.buffer.lock() {
            guard.lines.clear();
            guard.current.clear();
            guard.cursor_col = 0;
        }
    }

    pub fn resize(&self, rows: u16, cols: u16) -> Result<(), String> {
        let guard = self
            .master
            .lock()
            .map_err(|_| "PTY master lock poisoned".to_string())?;
        guard
            .resize(PtySize {
                rows: rows.max(8),
                cols: cols.max(40),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("failed to resize PTY: {e}"))
    }

    pub fn snapshot_lines(&self, max_lines: usize) -> Vec<String> {
        self.buffer
            .lock()
            .map(|b| b.snapshot(max_lines))
            .unwrap_or_default()
    }

    /// Format the recent sanitized terminal output for attaching to an agent turn.
    pub fn format_tail_for_agent(&self, max_lines: usize) -> String {
        format_sanitized_tail(&self.cwd, &self.snapshot_lines(max_lines))
    }
}

fn format_sanitized_tail(cwd: &Path, lines: &[String]) -> String {
    let joined = lines.join("\n");
    let clean = sanitize_ansi_fixed_point(&joined);
    let clipped = if clean.len() > 8000 {
        let mut start = clean.len() - 8000;
        while start < clean.len() && !clean.is_char_boundary(start) {
            start += 1;
        }
        &clean[start..]
    } else {
        &clean
    };
    let trimmed = clipped.trim();
    let mut longest_run = 2usize;
    let mut cur_run = 0usize;
    for ch in trimmed.chars() {
        if ch == '`' {
            cur_run += 1;
            if cur_run > longest_run {
                longest_run = cur_run;
            }
        } else {
            cur_run = 0;
        }
    }
    let fence = "`".repeat(longest_run + 1);
    let safe_cwd: String = cwd
        .display()
        .to_string()
        .chars()
        .filter(|c| !c.is_control() && *c != '`')
        .collect();
    format!(
        "Here is the recent terminal output from `{safe_cwd}`:\n{fence}text\n{trimmed}\n{fence}\nPlease diagnose or help with this."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vte_sink_processes_ansi_and_newlines_cleanly() {
        let mut buf = TerminalBuffer::new();
        let mut parser = Parser::new();
        {
            let mut sink = VteSink { buf: &mut buf };
            parser.advance(&mut sink, b"\x1b[32mhello\x1b[0m world\r\nline 2");
        }
        assert_eq!(buf.snapshot(10), vec!["hello world", "line 2"]);
    }

    #[test]
    fn format_tail_handles_multibyte_utf8_over_8000_bytes_without_panic() {
        let big = vec!["✓".repeat(3000)]; // 9000 UTF-8 bytes
        let formatted = format_sanitized_tail(Path::new("/tmp/demo"), &big);
        assert!(formatted.contains("✓"));
    }
}
