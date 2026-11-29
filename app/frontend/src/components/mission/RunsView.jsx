import React, { useCallback, useEffect, useState } from "react";
import {
  Activity, Pause, Play, Square, RefreshCw, Check, X, ShieldAlert, FileDiff, Cpu
} from "lucide-react";
import missionControlApi from "../../services/missionControlApi";
import useRunStream from "../../hooks/useRunStream";
import { EmptyState, ErrorState, LoadingState, RunStatusBadge } from "../common/StateViews";
import "../../styles/mission-control.css";

export default function RunsView({ initialRunId = null }) {
  const [activeRuns, setActiveRuns] = useState([]);
  const [history, setHistory] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [selectedRunId, setSelectedRunId] = useState(initialRunId);
  const [runDetail, setRunDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const { events, runStatus, isConnected, error: streamError } = useRunStream(selectedRunId);

  useEffect(() => {
    if (initialRunId) setSelectedRunId(initialRunId);
  }, [initialRunId]);

  const loadRunsAndApprovals = useCallback(async () => {
    try {
      const [runsRes, appRes] = await Promise.all([
        missionControlApi.listRuns(),
        missionControlApi.listApprovals().catch(() => ({ approvals: [] })),
      ]);
      const active = runsRes.activeRuns || [];
      const hist = runsRes.history || [];
      setActiveRuns(active);
      setHistory(hist);
      setApprovals(appRes.approvals || []);
      if (!selectedRunId) {
        const first = active[0]?.id || hist[0]?.id || null;
        if (first) setSelectedRunId(first);
      }
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [selectedRunId]);

  useEffect(() => {
    loadRunsAndApprovals();
  }, [loadRunsAndApprovals]);

  useEffect(() => {
    if (!selectedRunId) {
      setRunDetail(null);
      return;
    }
    missionControlApi.getRun(selectedRunId)
      .then((res) => setRunDetail(res.run || null))
      .catch(() => setRunDetail(null));
  }, [selectedRunId, runStatus]);

  const handleApproval = async (approvalId, approved) => {
    try {
      await missionControlApi.resolveApproval(approvalId, approved, approved ? "Approved in Runs UI" : "Denied in Runs UI");
      await loadRunsAndApprovals();
    } catch (err) {
      setError(err.message);
    }
  };

  const currentStatus = runStatus || runDetail?.status || "created";
  const allRuns = [...activeRuns, ...history];

  if (loading) return <div className="mc-page"><LoadingState message="Loading runs and live telemetry..." /></div>;

  return (
    <div className="mc-page">
      <div className="mc-header">
        <div>
          <h1 className="mc-title"><Activity size={20} aria-hidden="true" /> Runs & Execution Timeline</h1>
          <p className="mc-subtitle">
            Real-time SSE event stream with sequence replay, approvals, token/cost telemetry, and verification evidence.
          </p>
        </div>
        <button type="button" className="mc-btn mc-btn-secondary" onClick={loadRunsAndApprovals}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>

      {error && <ErrorState title="Run telemetry error" error={error} onRetry={loadRunsAndApprovals} />}
      {streamError && <ErrorState title="Stream notice" error={streamError} />}

      {approvals.length > 0 && (
        <div className="mc-card" style={{ borderColor: "rgba(234, 179, 8, 0.45)" }}>
          <div className="mc-card-header">
            <h2 className="mc-card-title"><ShieldAlert size={15} color="#facc15" aria-hidden="true" /> Pending Approvals ({approvals.length})</h2>
          </div>
          {approvals.map((a) => (
            <div key={a.id || a.approvalId} className="mc-event-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
              <div>
                <strong>{a.tool || a.action || "Action"}</strong>
                <div className="mc-mono" style={{ opacity: 0.85 }}>{a.reason || a.summary || JSON.stringify(a.args || {})}</div>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="mc-btn mc-btn-success" onClick={() => handleApproval(a.id || a.approvalId, true)}>
                  <Check size={13} aria-hidden="true" /> Approve
                </button>
                <button type="button" className="mc-btn mc-btn-danger" onClick={() => handleApproval(a.id || a.approvalId, false)}>
                  <X size={13} aria-hidden="true" /> Deny
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mc-grid-2" style={{ gridTemplateColumns: "300px 1fr" }}>
        <div className="mc-card">
          <h2 className="mc-card-title">Runs ({allRuns.length})</h2>
          {allRuns.length === 0 ? (
            <EmptyState title="No runs yet" description="Launch a task from Command Center to observe live execution." />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 520, overflowY: "auto" }}>
              {allRuns.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setSelectedRunId(r.id)}
                  className="mc-event-row"
                  style={{
                    textAlign: "left",
                    cursor: "pointer",
                    borderColor: selectedRunId === r.id ? "var(--accent, #3b82f6)" : undefined,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <span className="mc-mono" style={{ fontSize: 11 }}>{r.id}</span>
                    <RunStatusBadge status={r.id === selectedRunId ? currentStatus : r.status} />
                  </div>
                  <div style={{ marginTop: 5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {r.goal || "Untitled run"}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="mc-card">
          {!selectedRunId || !runDetail ? (
            <EmptyState title="Select a run" description="Choose a run on the left to inspect events, tool calls, usage, and verification." />
          ) : (
            <>
              <div className="mc-card-header" style={{ flexWrap: "wrap" }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <RunStatusBadge status={currentStatus} />
                    <span className="mc-mono">{runDetail.id}</span>
                    <span className="mc-chip">{isConnected ? "SSE Live" : "Replay / Snapshot"}</span>
                  </div>
                  <div style={{ marginTop: 6, fontWeight: 600 }}>{runDetail.goal}</div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  {currentStatus === "paused" ? (
                    <button type="button" className="mc-btn mc-btn-secondary" onClick={() => missionControlApi.resumeRun(runDetail.id).then(loadRunsAndApprovals)}>
                      <Play size={13} aria-hidden="true" /> Resume
                    </button>
                  ) : (
                    <button type="button" className="mc-btn mc-btn-secondary" onClick={() => missionControlApi.pauseRun(runDetail.id).then(loadRunsAndApprovals)}>
                      <Pause size={13} aria-hidden="true" /> Pause
                    </button>
                  )}
                  <button type="button" className="mc-btn mc-btn-danger" onClick={() => missionControlApi.cancelRun(runDetail.id).then(loadRunsAndApprovals)}>
                    <Square size={13} aria-hidden="true" /> Cancel
                  </button>
                </div>
              </div>

              <div className="mc-chip-row">
                <span className="mc-chip"><Cpu size={11} aria-hidden="true" /> Provider: {runDetail.actualProvider || "pending"}</span>
                <span className="mc-chip">Model: {runDetail.actualModel || runDetail.requestedModel || runDetail.model || "auto"}</span>
                {runDetail.fallbackReason && <span className="mc-chip">Fallback: {runDetail.fallbackReason}</span>}
                <span className="mc-chip">
                  Tokens ({runDetail.usage?.costMode || "reported"}): {runDetail.usage?.totalTokens ?? 0}
                  {runDetail.usage?.costUsd != null ? ` ($${Number(runDetail.usage.costUsd).toFixed(4)})` : ""}
                </span>
                <span className="mc-chip"><FileDiff size={11} aria-hidden="true" /> Files changed: {runDetail.filesChanged?.length ?? 0}</span>
              </div>

              {runDetail.error && <ErrorState title="Run failed" error={runDetail.error} />}
              {runDetail.result && (
                <div className="mc-event-row">
                  <div className="mc-label" style={{ marginBottom: 4 }}>Final Output</div>
                  <div style={{ whiteSpace: "pre-wrap" }}>{runDetail.result}</div>
                </div>
              )}

              <div className="mc-label">Live Event Timeline ({(events.length ? events : runDetail.events || runDetail.timeline || []).length})</div>
              <div className="mc-timeline">
                {(events.length ? events : runDetail.events || runDetail.timeline || []).map((evt, idx) => (
                  <div key={evt.id || evt.eventId || idx} className="mc-event-row">
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, opacity: 0.8 }}>
                      <span className="mc-mono">#{evt.sequence ?? idx + 1} {evt.type}</span>
                      <span>{evt.timestamp ? new Date(evt.timestamp).toLocaleTimeString() : ""}</span>
                    </div>
                    {evt.data && Object.keys(evt.data).length > 0 && (
                      <pre className="mc-mono" style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", overflowX: "auto" }}>
                        {JSON.stringify(evt.data, null, 2)}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
