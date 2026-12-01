import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileDiff,
  FolderGit2,
  GitBranch,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { classifyError } from "../api/client.js";
import type { ChangedFileEntry, ChangedFileStatus, RunChangesResponse } from "../api/types.js";
import { shortSha } from "../ui/format.js";
import { InlineError } from "../ui/states.js";

const STATUS_META: Record<ChangedFileStatus, { letter: string; label: string }> = {
  added: { letter: "A", label: "Added" },
  modified: { letter: "M", label: "Modified" },
  deleted: { letter: "D", label: "Deleted" },
  renamed: { letter: "R", label: "Renamed" },
  untracked: { letter: "?", label: "Untracked" },
};

function fileDisplayPath(file: ChangedFileEntry): string {
  return file.status === "renamed" && file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
}

function fileCounts(file: ChangedFileEntry) {
  if (file.binary) {
    return <span className="diff-bin-tag">BIN</span>;
  }
  return (
    <span className="changes-file-counts">
      {file.insertions > 0 || file.deletions === 0 ? (
        <span className="diff-stat-add">+{file.insertions}</span>
      ) : null}
      {file.deletions > 0 ? <span className="diff-stat-del">−{file.deletions}</span> : null}
    </span>
  );
}

function emptyDiffNotice(file: ChangedFileEntry): string {
  if (file.status === "renamed") return "File renamed without content changes.";
  if (file.status === "added" || file.status === "untracked") return "Empty file.";
  return "File metadata changed without textual line diffs.";
}

export interface ChangesPanelProps {
  data: RunChangesResponse | undefined;
  isPending: boolean;
  isFetching: boolean;
  error: unknown;
  onRefresh: () => void;
}

export function ChangesPanel({ data, isPending, isFetching, error, onRefresh }: ChangesPanelProps) {
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const fileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const files = data?.files ?? [];
  const normalizedFilter = filter.trim().toLowerCase();

  const filteredFiles = useMemo(() => {
    if (normalizedFilter === "") return files;
    return files.filter((file) => {
      if (file.path.toLowerCase().includes(normalizedFilter)) return true;
      if (file.oldPath?.toLowerCase().includes(normalizedFilter)) return true;
      return false;
    });
  }, [files, normalizedFilter]);

  const allCollapsed =
    filteredFiles.length > 0 && filteredFiles.every((file) => collapsed.has(file.path));

  const toggleFile = (filePath: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const toggleAll = (): void => {
    if (allCollapsed) {
      setCollapsed(new Set());
    } else {
      setCollapsed(new Set(filteredFiles.map((file) => file.path)));
    }
  };

  const jumpToFile = (filePath: string): void => {
    setSelectedPath(filePath);
    setCollapsed((prev) => {
      if (!prev.has(filePath)) return prev;
      const next = new Set(prev);
      next.delete(filePath);
      return next;
    });
    const el = fileRefs.current.get(filePath);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };

  if (isPending && data === undefined) {
    return (
      <div className="changes-panel" data-testid="changes-loading">
        <div className="changes-empty-card">
          <FileDiff size={20} className="faint" aria-hidden="true" />
          <div className="title">Inspecting workspace changes…</div>
          <p>Reading Git status and unified diffs from the run workspace.</p>
        </div>
      </div>
    );
  }

  if (error !== null && error !== undefined && data === undefined) {
    const failure = classifyError(error);
    return (
      <div className="changes-panel" data-testid="changes-error">
        <InlineError message={failure.message} />
        <div>
          <button
            type="button"
            className="btn sm"
            data-testid="changes-refresh"
            disabled={isFetching}
            onClick={onRefresh}
          >
            <RefreshCw
              size={12}
              className={isFetching ? "changes-refresh-spin" : undefined}
              aria-hidden="true"
            />
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (data === undefined || !data.available) {
    return (
      <div className="changes-panel" data-testid="changes-unavailable">
        <div className="changes-empty-card">
          <FolderGit2 size={20} className="faint" aria-hidden="true" />
          <div className="title">Workspace diff unavailable</div>
          <p>{data?.reason ?? "No Git workspace is available for this run."}</p>
          <button
            type="button"
            className="btn sm"
            data-testid="changes-refresh"
            disabled={isFetching}
            onClick={onRefresh}
          >
            <RefreshCw
              size={12}
              className={isFetching ? "changes-refresh-spin" : undefined}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </div>
    );
  }

  const refLabel = data.baseCommit
    ? `base ${shortSha(data.baseCommit)}`
    : data.headCommit
      ? `HEAD ${shortSha(data.headCommit)}`
      : null;
  const refTitle = data.baseCommit ?? data.headCommit ?? undefined;

  return (
    <div className="changes-panel" data-testid="changes-panel">
      <div className="changes-summary" data-testid="changes-summary">
        <div className="changes-summary-top">
          <span className="changes-ref-pill" title={data.workspacePath ?? undefined}>
            <GitBranch size={11} aria-hidden="true" />
            {data.branch ?? "detached"}
          </span>
          {refLabel ? (
            <span className="changes-ref-pill" title={refTitle}>
              {refLabel}
            </span>
          ) : null}
          <span className="changes-totals" data-testid="changes-totals">
            <span>
              {data.stats.filesChanged} {data.stats.filesChanged === 1 ? "file" : "files"}
            </span>
            <span className="diff-stat-add">+{data.stats.insertions}</span>
            <span className="diff-stat-del">−{data.stats.deletions}</span>
          </span>
        </div>

        <div className="changes-toolbar">
          <div className="changes-filter-wrap">
            <Search size={13} className="changes-filter-icon" aria-hidden="true" />
            <input
              type="text"
              className="input changes-filter-input"
              aria-label="Filter changed files"
              placeholder="Filter files…"
              data-testid="changes-filter"
              value={filter}
              onChange={(event) => setFilter(event.currentTarget.value)}
            />
            {filter !== "" ? (
              <button
                type="button"
                className="changes-filter-clear"
                aria-label="Clear file filter"
                onClick={() => setFilter("")}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {files.length > 0 ? (
            <button
              type="button"
              className="btn sm"
              data-testid="changes-toggle-all"
              onClick={toggleAll}
            >
              {allCollapsed ? (
                <>
                  <ChevronsUpDown size={12} aria-hidden="true" />
                  Expand all
                </>
              ) : (
                <>
                  <ChevronsDownUp size={12} aria-hidden="true" />
                  Collapse all
                </>
              )}
            </button>
          ) : null}
          <button
            type="button"
            className="btn sm"
            data-testid="changes-refresh"
            disabled={isFetching}
            onClick={onRefresh}
            title="Refresh workspace diff"
          >
            <RefreshCw
              size={12}
              className={isFetching ? "changes-refresh-spin" : undefined}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </div>

      {data.stats.truncatedFiles > 0 ? (
        <div className="note amber" data-testid="changes-truncated-files">
          <span>
            Showing {files.length} of {data.stats.filesChanged} changed files (
            {data.stats.truncatedFiles} omitted for performance).
          </span>
        </div>
      ) : null}

      {files.length === 0 ? (
        <div className="changes-empty-card" data-testid="changes-clean">
          <FileDiff size={20} className="faint" aria-hidden="true" />
          <div className="title">Working tree is clean</div>
          <p>No modified, staged, or untracked changes were found in this workspace.</p>
        </div>
      ) : filteredFiles.length === 0 ? (
        <div className="changes-empty-card" data-testid="changes-filter-empty">
          <div className="title">No matching files</div>
          <p>No changed files match &ldquo;{filter}&rdquo;.</p>
          <button type="button" className="btn sm" onClick={() => setFilter("")}>
            Clear filter
          </button>
        </div>
      ) : (
        <>
          <nav className="changes-filelist" aria-label="Changed files" data-testid="changes-list">
            {filteredFiles.map((file) => {
              const meta = STATUS_META[file.status];
              const displayPath = fileDisplayPath(file);
              return (
                <button
                  key={file.path}
                  type="button"
                  className={`changes-file-row${selectedPath === file.path ? " selected" : ""}`}
                  data-testid={`changes-list-item-${file.path}`}
                  onClick={() => jumpToFile(file.path)}
                >
                  <span
                    className={`diff-badge ${file.status}`}
                    title={meta.label}
                    aria-hidden="true"
                  >
                    {meta.letter}
                  </span>
                  <span className="sr-only">{meta.label} </span>
                  <span className="changes-file-path" title={displayPath}>
                    {displayPath}
                  </span>
                  {fileCounts(file)}
                </button>
              );
            })}
          </nav>

          <div className="changes-diffs" data-testid="changes-diffs">
            {filteredFiles.map((file) => {
              const meta = STATUS_META[file.status];
              const isCollapsed = collapsed.has(file.path);
              const displayPath = fileDisplayPath(file);
              return (
                <div
                  key={file.path}
                  ref={(node) => {
                    if (node === null) fileRefs.current.delete(file.path);
                    else fileRefs.current.set(file.path, node);
                  }}
                  className={`diff-file${selectedPath === file.path ? " selected" : ""}`}
                  data-testid={`diff-file-${file.path}`}
                >
                  <button
                    type="button"
                    className="diff-file-head"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleFile(file.path)}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={14} className="diff-file-chevron" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} className="diff-file-chevron" aria-hidden="true" />
                    )}
                    <span
                      className={`diff-badge ${file.status}`}
                      title={meta.label}
                      aria-hidden="true"
                    >
                      {meta.letter}
                    </span>
                    <span className="sr-only">{meta.label} </span>
                    <span className="diff-file-title" title={displayPath}>
                      {displayPath}
                    </span>
                    {file.truncated ? <span className="pill amber">Truncated</span> : null}
                    {fileCounts(file)}
                  </button>

                  {isCollapsed ? null : (
                    <div className="diff-body">
                      {file.binary ? (
                        <div className="diff-notice" data-testid={`diff-binary-${file.path}`}>
                          Binary file changed — diff preview is not available.
                        </div>
                      ) : file.hunks.length === 0 ? (
                        <div className="diff-notice">{emptyDiffNotice(file)}</div>
                      ) : (
                        <div className="diff-scroll">
                          <table className="diff-table">
                            <tbody>
                              {file.hunks.map((hunk, hunkIdx) => (
                                // biome-ignore lint/suspicious/noArrayIndexKey: hunk order is stable within a diff snapshot
                                <HunkRows key={`${hunk.header}-${hunkIdx}`} hunk={hunk} />
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                      {file.truncated ? (
                        <div
                          className="diff-truncated-foot"
                          data-testid={`diff-truncated-${file.path}`}
                        >
                          Diff preview truncated. Inspect the full file locally in the workspace.
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

function HunkRows({ hunk }: { hunk: ChangedFileEntry["hunks"][number] }) {
  return (
    <>
      <tr className="diff-hunk-row">
        <td colSpan={4} className="diff-hunk-cell">
          {hunk.header}
        </td>
      </tr>
      {hunk.lines.map((line, idx) => {
        const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: line positions are fixed within a hunk
          <tr key={idx} className={`diff-line diff-line-${line.kind}`}>
            <td className="diff-num diff-num-old">{line.oldLine ?? ""}</td>
            <td className="diff-num diff-num-new">{line.newLine ?? ""}</td>
            <td className="diff-sign" aria-hidden="true">
              {sign}
            </td>
            <td className="diff-code">{line.text}</td>
          </tr>
        );
      })}
    </>
  );
}
