import React, { useCallback, useEffect, useState } from "react";
import { FolderGit2, RefreshCw, Save, GitBranch, Shield, Terminal as TerminalIcon } from "lucide-react";
import missionControlApi from "../../services/missionControlApi";
import TerminalConsole from "../TerminalConsole";
import DiffViewer from "../DiffViewer";
import { EmptyState, ErrorState, LoadingState } from "../common/StateViews";
import "../../styles/mission-control.css";

export default function WorkspaceView() {
  const [files, setFiles] = useState([]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [fileContent, setFileContent] = useState("");
  const [originalContent, setOriginalContent] = useState("");
  const [gitStatus, setGitStatus] = useState("");
  const [gitDiff, setGitDiff] = useState("");
  const [isolatedWorkspaces, setIsolatedWorkspaces] = useState([]);
  const [subTab, setSubTab] = useState("files");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const loadWorkspace = useCallback(async () => {
    try {
      setLoading(true);
      const [filesRes, wsRes, statusRes, diffRes] = await Promise.all([
        missionControlApi.listWorkspaceFiles(),
        missionControlApi.getSecurityWorkspaces().catch(() => ({ workspaces: [] })),
        missionControlApi.runGitExec(["status", "--short"]).catch(() => ({ stdout: "" })),
        missionControlApi.runGitExec(["diff"]).catch(() => ({ stdout: "" })),
      ]);
      setFiles(filesRes.files || []);
      setIsolatedWorkspaces(wsRes.workspaces || []);
      setGitStatus(statusRes.stdout || statusRes.output || "Clean working tree");
      setGitDiff(diffRes.stdout || diffRes.output || "");
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  const handleOpenFile = async (filePath) => {
    try {
      const res = await missionControlApi.openWorkspaceFile(filePath);
      const text = res.content ?? "";
      setSelectedFile(filePath);
      setFileContent(text);
      setOriginalContent(text);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSave = async () => {
    if (!selectedFile) return;
    setSaving(true);
    try {
      await missionControlApi.saveWorkspaceFile(selectedFile, fileContent);
      setOriginalContent(fileContent);
      await loadWorkspace();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="mc-page"><LoadingState message="Loading workspace files, Git status, and isolated worktrees..." /></div>;

  return (
    <div className="mc-page">
      <div className="mc-header">
        <div>
          <h1 className="mc-title"><FolderGit2 size={20} aria-hidden="true" /> Workspace</h1>
          <p className="mc-subtitle">Main repository files, Git status/diffs, terminal, and isolated agent task workspaces.</p>
        </div>
        <button type="button" className="mc-btn mc-btn-secondary" onClick={loadWorkspace}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>

      {error && <ErrorState title="Workspace error" error={error} onRetry={loadWorkspace} />}

      <div className="mc-tabs" role="tablist">
        {[
          { id: "files", label: "Files & Editor" },
          { id: "git", label: "Git Status & Diff" },
          { id: "isolation", label: `Isolated Agent Workspaces (${isolatedWorkspaces.length})` },
          { id: "terminal", label: "Terminal" },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={subTab === t.id}
            className={`mc-tab ${subTab === t.id ? "active" : ""}`}
            onClick={() => setSubTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {subTab === "files" && (
        <div className="mc-grid-2" style={{ gridTemplateColumns: "300px 1fr" }}>
          <div className="mc-card">
            <h2 className="mc-card-title">Main Workspace Files ({files.length})</h2>
            <div style={{ maxHeight: 480, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
              {files.length === 0 ? <EmptyState title="No files found" /> : files.slice(0, 120).map((f) => {
                const p = typeof f === "string" ? f : (f.path || f.name);
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => handleOpenFile(p)}
                    className="mc-event-row mc-mono"
                    style={{ textAlign: "left", cursor: "pointer", padding: "6px 8px", borderColor: selectedFile === p ? "var(--accent, #3b82f6)" : undefined }}
                  >
                    {p}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="mc-card">
            <div className="mc-card-header">
              <span className="mc-mono">{selectedFile || "Select a file to inspect or edit"}</span>
              {selectedFile && (
                <button type="button" className="mc-btn mc-btn-primary" disabled={saving || fileContent === originalContent} onClick={handleSave}>
                  <Save size={13} aria-hidden="true" /> {saving ? "Saving..." : "Save"}
                </button>
              )}
            </div>
            {selectedFile ? (
              <textarea
                className="mc-textarea mc-mono"
                rows={20}
                value={fileContent}
                onChange={(e) => setFileContent(e.target.value)}
              />
            ) : (
              <EmptyState title="No file selected" description="Click any workspace file on the left to read or edit safely within PathGuard." />
            )}
          </div>
        </div>
      )}

      {subTab === "git" && (
        <div className="mc-card">
          <h2 className="mc-card-title"><GitBranch size={15} aria-hidden="true" /> Git Working Tree Status</h2>
          <pre className="mc-mono" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{gitStatus || "Clean working tree"}</pre>
          <h2 className="mc-card-title" style={{ marginTop: 10 }}>Diff Review</h2>
          {gitDiff ? <DiffViewer diff={gitDiff} /> : <EmptyState title="No unstaged diff" />}
        </div>
      )}

      {subTab === "isolation" && (
        <div className="mc-card">
          <h2 className="mc-card-title"><Shield size={15} aria-hidden="true" /> Isolated Agent Workspaces vs Main Workspace</h2>
          <p className="mc-subtitle">
            Each autonomous task receives a dedicated task workspace copy or Git worktree. Host folder copies isolate file edits from the main tree, not OS-level kernel/network syscalls unless Docker sandbox is enabled.
          </p>
          {isolatedWorkspaces.length === 0 ? (
            <EmptyState title="No active isolated agent workspaces" description="Isolated task workspaces appear here during multi-agent runs." />
          ) : (
            isolatedWorkspaces.map((w, i) => (
              <div key={w.taskId || i} className="mc-event-row">
                <strong>Task: {w.taskId}</strong> <span className="mc-chip">{w.agentId}</span>
                <div className="mc-mono" style={{ marginTop: 4 }}>{w.workspaceDir || w.worktreePath}</div>
              </div>
            ))
          )}
        </div>
      )}

      {subTab === "terminal" && (
        <div className="mc-card">
          <h2 className="mc-card-title"><TerminalIcon size={15} aria-hidden="true" /> Workspace Terminal</h2>
          <TerminalConsole />
        </div>
      )}
    </div>
  );
}
