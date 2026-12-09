//! Multi-file unified diff parser, inline file:line review comment model,
//! and local git diff / worktree reader for GoodVibes Desktop's Diff Multibuffer.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};

use gv_markdown::sanitize_ansi_fixed_point;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiffLineKind {
    Context,
    Add,
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub new_start: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub additions: usize,
    pub deletions: usize,
    pub hunks: Vec<DiffHunk>,
}

/// Inline PR-style review comment attached to a specific file & line in the Diff Multibuffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InlineReviewComment {
    pub id: String,
    pub file_path: String,
    pub line_number: u32,
    pub body: String,
}

impl InlineReviewComment {
    pub fn new(file_path: impl Into<String>, line_number: u32, body: impl Into<String>) -> Self {
        Self {
            id: format!("rc-{}", &Uuid::new_v4().to_string()[..8]),
            file_path: file_path.into(),
            line_number,
            body: body.into(),
        }
    }
}

/// Format staged inline diff comments into one structured, file:line-anchored
/// steering prompt for the active GoodVibes / hosted harness session.
pub fn format_review_comments_prompt(comments: &[InlineReviewComment]) -> String {
    if comments.is_empty() {
        return String::new();
    }
    let mut out = String::from("Please address these inline diff review comments:\n");
    for (idx, c) in comments.iter().enumerate() {
        out.push_str(&format!(
            "\n{}. `{}` line {}: {}",
            idx + 1,
            c.file_path,
            c.line_number,
            c.body.trim()
        ));
    }
    out
}

const MAX_GIT_DIFF_BYTES: u64 = 8 * 1024 * 1024;
const MAX_GIT_WORKTREE_BYTES: u64 = 1024 * 1024;

/// Parse standard `git diff` unified output into multi-file hunks with exact line numbers.
///
/// Sanitizes ANSI escape sequences **per line** after splitting on newlines so an
/// unterminated escape sequence inside one file can never swallow subsequent hunks or files.
pub fn parse_unified_diff(raw: &str) -> Vec<DiffFile> {
    let mut files: Vec<DiffFile> = Vec::new();
    let mut current_file: Option<DiffFile> = None;
    let mut current_hunk: Option<DiffHunk> = None;
    let mut old_ln: u32 = 0;
    let mut new_ln: u32 = 0;
    let mut rem_old: u32 = 0;
    let mut rem_new: u32 = 0;

    let flush_hunk = |file: &mut Option<DiffFile>, hunk: &mut Option<DiffHunk>| {
        if let (Some(f), Some(h)) = (file.as_mut(), hunk.take()) {
            f.hunks.push(h);
        }
    };
    let flush_file = |files: &mut Vec<DiffFile>,
                      file: &mut Option<DiffFile>,
                      hunk: &mut Option<DiffHunk>| {
        flush_hunk(file, hunk);
        if let Some(f) = file.take() {
            files.push(f);
        }
    };

    for raw_line in raw.lines() {
        let line = sanitize_ansi_fixed_point(raw_line.trim_end_matches('\r'));

        if let Some(rest) = line.strip_prefix("diff --git ") {
            flush_file(&mut files, &mut current_file, &mut current_hunk);
            rem_old = 0;
            rem_new = 0;
            let mut parts = rest.split_whitespace();
            let a_path = parts
                .next()
                .map(|s| strip_git_diff_prefix(s).to_string());
            let b_path = parts
                .next()
                .map(|s| strip_git_diff_prefix(s).to_string())
                .unwrap_or_else(|| a_path.clone().unwrap_or_default());
            current_file = Some(DiffFile {
                path: b_path,
                old_path: a_path,
                additions: 0,
                deletions: 0,
                hunks: Vec::new(),
            });
            continue;
        }

        // Only parse file headers when outside an active hunk so added `+++ ...`
        // or removed `--- ...` lines inside a hunk can never spoof file paths.
        if current_hunk.is_none()
            && (line.starts_with("--- ") || line.starts_with("+++ ") || line.starts_with("index "))
        {
            if let Some(raw_b) = line.strip_prefix("+++ ")
                && raw_b != "/dev/null"
                && let Some(file) = current_file.as_mut()
            {
                file.path = strip_git_diff_prefix(raw_b).to_string();
            }
            continue;
        }

        if line.starts_with("@@ ") && (rem_old == 0 && rem_new == 0 || current_hunk.is_none()) {
            flush_hunk(&mut current_file, &mut current_hunk);
            let (o_start, o_count, n_start, n_count) = parse_hunk_header(&line);
            old_ln = o_start;
            new_ln = n_start;
            rem_old = o_count;
            rem_new = n_count;
            current_hunk = Some(DiffHunk {
                header: line,
                old_start: o_start,
                new_start: n_start,
                lines: Vec::new(),
            });
            continue;
        }

        if let (Some(file), Some(hunk)) = (current_file.as_mut(), current_hunk.as_mut()) {
            if let Some(added) = line.strip_prefix('+') {
                file.additions += 1;
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Add,
                    old_line: None,
                    new_line: Some(new_ln),
                    text: added.to_string(),
                });
                new_ln = new_ln.saturating_add(1);
                rem_new = rem_new.saturating_sub(1);
            } else if let Some(removed) = line.strip_prefix('-') {
                file.deletions += 1;
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Remove,
                    old_line: Some(old_ln),
                    new_line: None,
                    text: removed.to_string(),
                });
                old_ln = old_ln.saturating_add(1);
                rem_old = rem_old.saturating_sub(1);
            } else if let Some(ctx) = line.strip_prefix(' ') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(old_ln),
                    new_line: Some(new_ln),
                    text: ctx.to_string(),
                });
                old_ln = old_ln.saturating_add(1);
                new_ln = new_ln.saturating_add(1);
                rem_old = rem_old.saturating_sub(1);
                rem_new = rem_new.saturating_sub(1);
            }
            if rem_old == 0 && rem_new == 0 {
                flush_hunk(&mut current_file, &mut current_hunk);
            }
        }
    }

    flush_file(&mut files, &mut current_file, &mut current_hunk);
    files
}

fn strip_git_diff_prefix(raw: &str) -> &str {
    for prefix in ["a/", "b/", "i/", "w/", "c/", "o/"] {
        if let Some(rest) = raw.strip_prefix(prefix) {
            return rest;
        }
    }
    raw
}

fn parse_hunk_range(spec: &str) -> Option<(u32, u32)> {
    let mut parts = spec.split(',');
    let start = parts.next()?.parse::<u32>().ok()?;
    let count = match parts.next() {
        Some(c) => c.parse::<u32>().ok()?,
        None => 1,
    };
    Some((start, count))
}

fn parse_hunk_header(header: &str) -> (u32, u32, u32, u32) {
    // Strictly parse between opening `@@ ` and closing ` @@` so tokens in
    // trailing function context (e.g. `const x = -1 +2;`) never corrupt line numbers.
    let mut old_start = 1;
    let mut old_count = 0;
    let mut new_start = 1;
    let mut new_count = 0;
    let range_spec = header
        .strip_prefix("@@ ")
        .and_then(|s| s.split(" @@").next())
        .unwrap_or("");
    for part in range_spec.split_whitespace() {
        if let Some(rest) = part.strip_prefix('-')
            && let Some((s, c)) = parse_hunk_range(rest)
        {
            old_start = s;
            old_count = c;
        } else if let Some(rest) = part.strip_prefix('+')
            && let Some((s, c)) = parse_hunk_range(rest)
        {
            new_start = s;
            new_count = c;
        }
    }
    (old_start, old_count, new_start, new_count)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalWorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
}

fn run_bounded_git(repo_dir: &Path, args: &[&str], max_bytes: u64) -> Result<(bool, Vec<u8>), String> {
    let mut child = Command::new("git")
        .args(args)
        .current_dir(repo_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to run git: {e}"))?;

    let mut buf = Vec::new();
    let mut truncated = false;
    if let Some(stdout) = child.stdout.take() {
        let mut reader = stdout.take(max_bytes + 1);
        reader
            .read_to_end(&mut buf)
            .map_err(|e| format!("failed to read git output: {e}"))?;
        if buf.len() as u64 > max_bytes {
            buf.truncate(max_bytes as usize);
            truncated = true;
            let _ = child.kill();
        }
    }
    let status = child
        .wait()
        .map_err(|e| format!("failed waiting for git: {e}"))?;
    Ok((status.success() || truncated, buf))
}

/// Read live `git diff HEAD` for a local project or worktree directory (read-only).
pub fn load_local_git_diff(repo_dir: &Path) -> Result<Vec<DiffFile>, String> {
    let (ok, bytes) = run_bounded_git(
        repo_dir,
        &[
            "-c",
            "core.fsmonitor=false",
            "diff",
            "--no-prefix",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "HEAD",
            "--",
        ],
        MAX_GIT_DIFF_BYTES,
    )?;
    if !ok {
        let (_, fallback_bytes) = run_bounded_git(
            repo_dir,
            &[
                "-c",
                "core.fsmonitor=false",
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--",
            ],
            MAX_GIT_DIFF_BYTES,
        )?;
        let text = String::from_utf8_lossy(&fallback_bytes);
        return Ok(parse_unified_diff(&text));
    }
    let text = String::from_utf8_lossy(&bytes);
    Ok(parse_unified_diff(&text))
}

/// Read `git worktree list --porcelain` for a local repository (read-only).
pub fn load_local_git_worktrees(repo_dir: &Path) -> Result<Vec<LocalWorktreeInfo>, String> {
    let (ok, bytes) = run_bounded_git(
        repo_dir,
        &[
            "-c",
            "core.fsmonitor=false",
            "worktree",
            "list",
            "--porcelain",
        ],
        MAX_GIT_WORKTREE_BYTES,
    )?;
    if !ok {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut result = Vec::new();
    let mut current: Option<LocalWorktreeInfo> = None;

    for line in text.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(wt) = current.take() {
                result.push(wt);
            }
            current = Some(LocalWorktreeInfo {
                path: path.trim().to_string(),
                branch: None,
                head: None,
            });
        } else if let Some(head) = line.strip_prefix("HEAD ") {
            if let Some(wt) = current.as_mut() {
                wt.head = Some(head.trim().chars().take(8).collect());
            }
        } else if let Some(branch) = line.strip_prefix("branch ")
            && let Some(wt) = current.as_mut()
        {
            let short = branch
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(branch.trim());
            wt.branch = Some(short.to_string());
        }
    }
    if let Some(wt) = current {
        result.push(wt);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multi_file_unified_diff_with_line_numbers_and_counts() {
        let sample = "\
diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,3 +10,4 @@ function verify() {
 const ok = true;
-if (oldCheck) return false;
+if (strictIssuerCheck) return false;
+logVerified();
 return ok;
";
        let files = parse_unified_diff(sample);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "src/auth.ts");
        assert_eq!(files[0].additions, 2);
        assert_eq!(files[0].deletions, 1);
        assert_eq!(files[0].hunks[0].lines[1].old_line, Some(11));
        assert_eq!(files[0].hunks[0].lines[2].new_line, Some(11));
    }

    #[test]
    fn formats_inline_review_comments_into_anchored_steer_prompt() {
        let prompt = format_review_comments_prompt(&[
            InlineReviewComment::new("src/auth.ts", 42, "Fail closed when iss is absent."),
            InlineReviewComment::new("src/test.ts", 19, "Add regression case."),
        ]);
        assert!(prompt.contains("`src/auth.ts` line 42: Fail closed when iss is absent."));
        assert!(prompt.contains("`src/test.ts` line 19: Add regression case."));
    }

    #[test]
    fn resists_cross_file_ansi_hiding_path_spoofing_and_context_offset_corruption() {
        let hostile = "\
diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1,1 +1,2 @@
 ok
+// \x1bP
diff --git a/src/auth.rs b/src/auth.rs
--- a/src/auth.rs
+++ b/src/auth.rs
@@ -40,1 +45,2 @@ // offset -1 +2
 fn check() {}
+++ b/README.md
";
        let files = parse_unified_diff(hostile);
        assert_eq!(files.len(), 2, "second file must not be swallowed by ESC P");
        assert_eq!(files[1].path, "src/auth.rs", "hunk line must not spoof path");
        assert_eq!(files[1].additions, 1);
        assert_eq!(files[1].hunks[0].old_start, 40);
        assert_eq!(files[1].hunks[0].new_start, 45);
    }
}
