import React, { useCallback, useEffect, useState } from "react";
import { Brain, RefreshCw, Trash2, Layers, FileText, Gauge } from "lucide-react";
import missionControlApi from "../../services/missionControlApi";
import { EmptyState, ErrorState, LoadingState } from "../common/StateViews";
import "../../styles/mission-control.css";

const MEMORY_SCOPES = [
  { id: "session", label: "Session Memory" },
  { id: "project", label: "Project Memory" },
  { id: "user", label: "User Memory" },
];

export default function KnowledgeView() {
  const [scope, setScope] = useState("project");
  const [memories, setMemories] = useState([]);
  const [files, setFiles] = useState([]);
  const [telemetry, setTelemetry] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadKnowledge = useCallback(async () => {
    try {
      setLoading(true);
      const [memRes, filesRes, telRes] = await Promise.all([
        missionControlApi.getMemory({ level: scope }).catch(() => ({ memories: [] })),
        missionControlApi.listWorkspaceFiles().catch(() => ({ files: [] })),
        missionControlApi.getContextTelemetry({ messages: [] }).catch(() => null),
      ]);
      setMemories(memRes.memories || memRes.items || []);
      setFiles(filesRes.files || []);
      setTelemetry(telRes);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [scope]);

  useEffect(() => {
    loadKnowledge();
  }, [loadKnowledge]);

  const handleDeleteMemory = async (id) => {
    try {
      await missionControlApi.deleteMemory(id);
      setMemories((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      setError(err.message);
    }
  };

  if (loading) return <div className="mc-page"><LoadingState message="Loading Knowledge, Memory scopes, and Context telemetry..." /></div>;

  return (
    <div className="mc-page">
      <div className="mc-header">
        <div>
          <h1 className="mc-title"><Brain size={20} aria-hidden="true" /> Knowledge & Memory</h1>
          <p className="mc-subtitle">Scoped Session, Project, and User memory, indexed repository context, and compaction telemetry.</p>
        </div>
        <button type="button" className="mc-btn mc-btn-secondary" onClick={loadKnowledge}>
          <RefreshCw size={14} aria-hidden="true" /> Reindex / Refresh
        </button>
      </div>

      {error && <ErrorState title="Knowledge error" error={error} onRetry={loadKnowledge} />}

      <div className="mc-grid-2">
        <div className="mc-card">
          <div className="mc-card-header">
            <h2 className="mc-card-title"><Layers size={15} aria-hidden="true" /> Memory Scopes</h2>
          </div>
          <div className="mc-tabs" role="tablist" aria-label="Memory Scope">
            {MEMORY_SCOPES.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={scope === s.id}
                className={`mc-tab ${scope === s.id ? "active" : ""}`}
                onClick={() => setScope(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>

          {memories.length === 0 ? (
            <EmptyState title={`No ${scope} memories`} description="Memories stored at this scope will appear here." />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 380, overflowY: "auto" }}>
              {memories.map((m) => (
                <div key={m.id} className="mc-event-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                  <div>
                    <div>{m.content || m.text || m.summary}</div>
                    <div className="mc-chip-row" style={{ marginTop: 4 }}>
                      <span className="mc-chip">Scope: {m.level || scope}</span>
                      {m.category && <span className="mc-chip">{m.category}</span>}
                    </div>
                  </div>
                  {m.id && (
                    <button type="button" className="mc-btn mc-btn-danger" aria-label="Delete memory" onClick={() => handleDeleteMemory(m.id)}>
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="mc-card">
          <h2 className="mc-card-title"><Gauge size={15} aria-hidden="true" /> Context Budget & Compaction Telemetry</h2>
          {telemetry ? (
            <pre className="mc-mono" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{JSON.stringify(telemetry, null, 2)}</pre>
          ) : (
            <EmptyState title="No active context telemetry" description="Context usage metrics are reported during active runs." />
          )}

          <h2 className="mc-card-title" style={{ marginTop: 10 }}><FileText size={15} aria-hidden="true" /> Indexed Repository Files ({files.length})</h2>
          <div style={{ maxHeight: 200, overflowY: "auto" }} className="mc-chip-row">
            {files.slice(0, 50).map((f) => {
              const p = typeof f === "string" ? f : (f.path || f.name);
              return <span key={p} className="mc-chip mc-mono">{p}</span>;
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
