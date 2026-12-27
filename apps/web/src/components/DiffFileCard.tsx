import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, FolderOpen, MessageSquarePlus, RotateCcw } from 'lucide-react';
import { firstChars } from '@goodvibes/contracts';
import { openWorkspaceFile, revealInFileManager } from '../lib/desktop-actions.ts';
import { useIsOnThisComputer } from '../lib/desktop-hosts.ts';
import type { ParsedDiffFile, ParsedDiffHunk, ParsedDiffLine } from '../lib/diff-parser.ts';
import { isInputMethodKey } from '../lib/safe-browser.ts';

const LARGE_DIFF_THRESHOLD = 300;
const DIFF_WINDOW_SIZE = 160;
const DIFF_WINDOW_OVERSCAN = 40;
const DIFF_LINE_HEIGHT_PX = 18;
/** Of a longer line, as in a minified file, only the beginning is drawn: with millions of characters the page stands still. */
const MAX_LINE_CHARS = 10_000;

interface FlatDiffRow {
  readonly key: string;
  readonly kind: 'hunk-header' | 'line';
  readonly hunk?: ParsedDiffHunk | undefined;
  readonly line?: ParsedDiffLine | undefined;
}

export interface DiffFileCardProps {
  readonly file: ParsedDiffFile;
  readonly collapsed: boolean;
  readonly diffMode?: 'head' | 'unstaged' | 'staged' | undefined;
  readonly isStaged?: boolean | undefined;
  readonly isUnstaged?: boolean | undefined;
  /** Git was not told of the file yet. */
  readonly isNew?: boolean | undefined;
  /** Not all of its lines are here yet; `onLoadLines` gets them. */
  readonly isCut?: boolean | undefined;
  readonly onLoadLines?: ((filePath: string) => void) | undefined;
  readonly hasSendToChat?: boolean | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
  readonly onToggleCollapse: (filePath: string) => void;
  /** Without these there is nothing to stage or revert, as between two branches. */
  readonly onStageFile?: ((filePath: string) => void) | undefined;
  readonly onUnstageFile?: ((filePath: string) => void) | undefined;
  readonly onRevertFile?: ((filePath: string) => void) | undefined;
  readonly onStageHunk?: ((filePath: string, hunk: ParsedDiffHunk) => void) | undefined;
  readonly onUnstageHunk?: ((filePath: string, hunk: ParsedDiffHunk) => void) | undefined;
  readonly onRevertHunk?: ((filePath: string, hunk: ParsedDiffHunk) => void) | undefined;
  readonly onSendHunkComment?: ((filePath: string, hunk: ParsedDiffHunk, comment: string) => void) | undefined;
  /** Counts the files in which a comment is being written. */
  readonly onCommenting?: ((count: (before: number) => number) => void) | undefined;
}

export const DiffFileCard = memo(function DiffFileCard(props: DiffFileCardProps) {
  const {
    file,
    collapsed,
    diffMode,
    isStaged,
    isUnstaged,
    isNew,
    isCut,
    onLoadLines,
    hasSendToChat,
    workspaceRoot,
    onNotify,
    onToggleCollapse,
    onStageFile,
    onUnstageFile,
    onRevertFile,
    onStageHunk,
    onUnstageHunk,
    onRevertHunk,
    onSendHunkComment,
    onCommenting,
  } = props;

  // Keep hunk review comment draft local to this card so typing never re-renders sibling diff files
  const isOnThisComputer = useIsOnThisComputer();
  const [commentingHunkId, setCommentingHunkId] = useState<string | null>(null);
  const [hunkCommentText, setHunkCommentText] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [expandedAll, setExpandedAll] = useState(false);
  const isCommenting = commentingHunkId !== null;
  useEffect(() => {
    if (!isCommenting || !onCommenting) return undefined;
    onCommenting((n) => n + 1);
    return () => onCommenting((n) => n - 1);
  }, [isCommenting, onCommenting]);

  const flatRows = useMemo<readonly FlatDiffRow[]>(() => {
    if (file.hunks.length > 0) {
      const rows: FlatDiffRow[] = [];
      for (const hunk of file.hunks) {
        rows.push({ key: `h:${hunk.id}`, kind: 'hunk-header', hunk });
        for (let i = 0; i < hunk.lines.length; i += 1) {
          rows.push({ key: `l:${hunk.id}:${i}`, kind: 'line', line: hunk.lines[i] });
        }
      }
      return rows;
    }
    return file.lines.map((line, i) => ({ key: `f:${i}`, kind: 'line', line }));
  }, [file]);

  const shouldVirtualize = !expandedAll && flatRows.length > LARGE_DIFF_THRESHOLD;
  const visibleStart = shouldVirtualize
    ? Math.max(0, Math.floor(scrollTop / DIFF_LINE_HEIGHT_PX) - DIFF_WINDOW_OVERSCAN)
    : 0;
  const visibleEnd = shouldVirtualize
    ? Math.min(flatRows.length, visibleStart + DIFF_WINDOW_SIZE)
    : flatRows.length;
  const topSpacerPx = shouldVirtualize ? visibleStart * DIFF_LINE_HEIGHT_PX : 0;
  const bottomSpacerPx = shouldVirtualize ? Math.max(0, (flatRows.length - visibleEnd) * DIFF_LINE_HEIGHT_PX) : 0;
  const renderedRows = shouldVirtualize ? flatRows.slice(visibleStart, visibleEnd) : flatRows;

  const submitComment = (hunk: ParsedDiffHunk): void => {
    const trimmed = hunkCommentText.trim();
    if (!trimmed) return;
    onSendHunkComment?.(file.path, hunk, trimmed);
    setCommentingHunkId(null);
    setHunkCommentText('');
  };

  return (
    <div className="gv-diff-file">
      <div className="gv-diff-file-head">
        <button
          type="button"
          className="gv-diff-file-toggle"
          onClick={() => onToggleCollapse(file.path)}
        >
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <span className="gv-mono">{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</span>
        </button>
        <div className="gv-row">
          {isStaged && <span className="gv-pill gv-pill-ok" style={{ fontSize: 10 }}>staged</span>}
          {isUnstaged && <span className="gv-pill" style={{ fontSize: 10 }}>modified</span>}
          {isNew && <span className="gv-pill" style={{ fontSize: 10 }}>new</span>}
          <span className="gv-text-success" style={{ fontSize: 11 }}>+{file.additions}</span>
          <span className="gv-text-danger" style={{ fontSize: 11 }}>-{file.deletions}</span>
          {isOnThisComputer && workspaceRoot && (
            <>
              <button
                type="button"
                className="gv-icon-btn"
                title="Show in Folder"
                aria-label={`Show ${file.path} in its folder`}
                onClick={() => {
                  void revealInFileManager(file.path, workspaceRoot).then((ok) => {
                    if (!ok) onNotify?.(`The folder of ${file.path} could not be shown.`, 'error');
                  });
                }}
              >
                <FolderOpen size={11} />
              </button>
              <button
                type="button"
                className="gv-icon-btn"
                title="Open File"
                aria-label={`Open ${file.path}`}
                onClick={() => {
                  void openWorkspaceFile(file.path, workspaceRoot).then((ok) => {
                    if (!ok) onNotify?.(`${file.path} could not be opened.`, 'error');
                  });
                }}
              >
                <ExternalLink size={11} />
              </button>
            </>
          )}
          {onStageFile && (
            <button
              type="button"
              className="gv-icon-btn"
              title="Stage this file"
              onClick={() => onStageFile(file.path)}
            >
              +
            </button>
          )}
          {onUnstageFile && (
            <button
              type="button"
              className="gv-icon-btn"
              title="Unstage this file"
              onClick={() => onUnstageFile(file.path)}
            >
              −
            </button>
          )}
          {onRevertFile && (
            <button
              type="button"
              className="gv-icon-btn"
              title="Take back the changes to this file"
              onClick={() => onRevertFile(file.path)}
            >
              <RotateCcw size={11} />
            </button>
          )}
        </div>
      </div>
      {!collapsed && (
        <div
          className="gv-diff-body"
          onScroll={shouldVirtualize ? (e) => setScrollTop(e.currentTarget.scrollTop) : undefined}
        >
          {shouldVirtualize && (
            <div className="gv-row-between gv-muted" style={{ padding: '4px 8px', fontSize: 11, borderBottom: '1px solid var(--line)' }}>
              <span>{flatRows.length.toLocaleString()} lines, drawn as you scroll</span>
              <button
                type="button"
                className="gv-btn"
                style={{ fontSize: 10, padding: '1px 6px' }}
                onClick={() => setExpandedAll(true)}
              >
                Show all
              </button>
            </div>
          )}
          {topSpacerPx > 0 && <div style={{ height: topSpacerPx }} aria-hidden="true" />}
          {renderedRows.map((row) => {
            if (row.kind === 'hunk-header' && row.hunk) {
              const hunk = row.hunk;
              return (
                <div key={row.key}>
                  <div className="gv-diff-line hunk gv-row-between" style={{ paddingRight: 6 }}>
                    <span>{hunk.header}</span>
                    <span className="gv-row" style={{ gap: 4 }}>
                      {/* A new file is one part, so its own buttons above do the same. */}
                      {diffMode === 'unstaged' && !isNew && onStageHunk && (
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Stage this part"
                          onClick={() => onStageHunk(file.path, hunk)}
                        >
                          +
                        </button>
                      )}
                      {diffMode === 'staged' && onUnstageHunk && (
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Unstage this part"
                          onClick={() => onUnstageHunk(file.path, hunk)}
                        >
                          −
                        </button>
                      )}
                      {hasSendToChat && (
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Tell the agent something about this part"
                          onClick={() => {
                            setCommentingHunkId(commentingHunkId === hunk.id ? null : hunk.id);
                            setHunkCommentText('');
                          }}
                        >
                          <MessageSquarePlus size={11} />
                        </button>
                      )}
                      {diffMode !== 'staged' && !isNew && onRevertHunk && (
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Take this part back"
                          onClick={() => onRevertHunk(file.path, hunk)}
                        >
                          <RotateCcw size={11} />
                        </button>
                      )}
                    </span>
                  </div>
                  {commentingHunkId === hunk.id && (
                    <div className="gv-row-wrap" style={{ padding: '6px 8px', background: 'var(--bg-elevated, rgba(255,255,255,0.03))' }}>
                      <input
                        autoFocus
                        className="gv-input"
                        style={{ flex: '1 1 230px', minWidth: 0, fontSize: 12 }}
                        aria-label={`What the agent should know about ${file.path}, line ${hunk.newStart}`}
                        placeholder="What the agent should know"
                        value={hunkCommentText}
                        onChange={(e) => setHunkCommentText(e.target.value)}
                        onKeyDown={(e) => {
                          if (isInputMethodKey(e)) return;
                          if (e.key === 'Escape') {
                            setCommentingHunkId(null);
                          } else if (e.key === 'Enter' && hunkCommentText.trim()) {
                            submitComment(hunk);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        disabled={!hunkCommentText.trim()}
                        onClick={() => submitComment(hunk)}
                      >
                        Send
                      </button>
                    </div>
                  )}
                </div>
              );
            }
            const line = row.line;
            if (!line) return null;
            return (
              <div key={row.key} className={`gv-diff-line ${line.kind}`}>
                {line.text.length > MAX_LINE_CHARS
                  ? `${firstChars(line.text, MAX_LINE_CHARS)}… ${(line.text.length - MAX_LINE_CHARS).toLocaleString('en-US')} more characters`
                  : line.text || ' '}
              </div>
            );
          })}
          {bottomSpacerPx > 0 && <div style={{ height: bottomSpacerPx }} aria-hidden="true" />}
          {file.missingLines !== undefined && (
            <div className="gv-diff-line meta">
              {`… ${file.missingLines.toLocaleString('en-US')} more changed line${file.missingLines === 1 ? '' : 's'}: too long to show all of it`}
            </div>
          )}
          {isCut && (
            <div className="gv-row-between gv-muted" style={{ padding: '4px 8px', fontSize: 11 }}>
              <span>There are too many changes to show them all at once.</span>
              <button type="button" className="gv-btn" style={{ fontSize: 10, padding: '1px 6px' }} onClick={() => onLoadLines?.(file.path)}>
                Show this file
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
