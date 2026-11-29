import React, { useEffect, useState } from "react";
import { Play, ListChecks, Shield, Cpu, FolderGit2, Paperclip, DollarSign, Clock } from "lucide-react";
import missionControlApi from "../../services/missionControlApi";
import { LoadingState, ErrorState } from "../common/StateViews";
import "../../styles/mission-control.css";

const MODES = [
  { id: "chat", label: "Chat" },
  { id: "plan", label: "Plan" },
  { id: "build", label: "Build" },
  { id: "research", label: "Research" },
];

const AUTONOMY_LEVELS = [
  { id: "read_only", label: "Read-only", desc: "Inspection & search only; all file/shell writes denied." },
  { id: "approval_required", label: "Approval-required", desc: "Prompts for human approval before risky writes or shell commands." },
  { id: "supervised_build", label: "Supervised build", desc: "Allows workspace-scoped edits and tests with audit logging." },
];

export default function CommandCenter({ onRunCreated, activeProject }) {
  const [workspaces, setWorkspaces] = useState([]);
  const [workspaceId, setWorkspaceId] = useState(activeProject?.id || "default");
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState("build");
  const [autonomy, setAutonomy] = useState("approval_required");
  const [modelStrategy, setModelStrategy] = useState("auto");
  const [explicitModel, setExplicitModel] = useState("");
  const [models, setModels] = useState([]);
  const [maxSteps, setMaxSteps] = useState(15);
  const [budgetUsd, setBudgetUsd] = useState("");
  const [timeoutSec, setTimeoutSec] = useState(300);
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const [workspaceFiles, setWorkspaceFiles] = useState([]);
  const [attachedFiles, setAttachedFiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        setLoading(true);
        const [wsRes, llmRes, filesRes] = await Promise.all([
          missionControlApi.getWorkspaces(controller.signal).catch(() => ({ workspaces: [] })),
          missionControlApi.getLlmModels(controller.signal).catch(() => ({ models: [] })),
          missionControlApi.listWorkspaceFiles(controller.signal).catch(() => ({ files: [] })),
        ]);
        const wsList = wsRes.workspaces || [];
        setWorkspaces(wsList);
        if (wsRes.activeWorkspaceId) setWorkspaceId(wsRes.activeWorkspaceId);
        else if (wsList[0]?.id) setWorkspaceId(wsList[0].id);

        const modelList = (llmRes.models || []).map((m) => m.filename || m.name || m.id).filter(Boolean);
        setModels(modelList);
        if (modelList[0]) setExplicitModel(modelList[0]);
        setWorkspaceFiles((filesRes.files || []).slice(0, 60));
      } catch (err) {
        if (err.name !== "AbortError") setError(err.message);
      } finally {
        setLoading(false);
      }
    })();
    return () => controller.abort();
  }, []);

  const toggleAttachment = (filePath) => {
    setAttachedFiles((prev) =>
      prev.includes(filePath) ? prev.filter((p) => p !== filePath) : [...prev, filePath]
    );
  };

  const expectedApprovals =
    autonomy === "read_only" || mode === "plan" || mode === "chat"
      ? "None (read-only boundary enforced by PolicyEngine)"
      : autonomy === "approval_required"
      ? "Shell commands, file deletions, and external network/MCP actions require explicit approval"
      : "Workspace writes allowed; destructive/out-of-root actions still require approval";

  const isLocalModel = modelStrategy === "auto" || !explicitModel.includes("/");
  const costEstimateText = isLocalModel
    ? "Estimated: $0.00 (local inference; exact token usage reported after completion)"
    : budgetUsd
    ? `Estimated cap: up to $${Number(budgetUsd).toFixed(2)} (actual cost reported by provider if available)`
    : "Estimated: provider-dependent (reported on run completion)";

  const handleSubmit = async (planFirst) => {
    if (!goal.trim()) {
      setError("Please enter a goal before starting a run.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const idempotencyKey = `mc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await missionControlApi.submitRun({
        workspaceId,
        goal: goal.trim(),
        mode: planFirst ? "plan" : mode,
        autonomy: planFirst ? "read_only" : autonomy,
        modelStrategy,
        model: modelStrategy === "explicit" ? explicitModel : "auto",
        maxSteps: Number(maxSteps) || 15,
        budgetUsd: budgetUsd !== "" ? Number(budgetUsd) : null,
        timeoutMs: (Number(timeoutSec) || 300) * 1000,
        acceptanceCriteria: acceptanceCriteria
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        attachedFiles,
        planFirst,
        idempotencyKey,
      });
      setGoal("");
      if (onRunCreated && res.runId) {
        onRunCreated(res.runId);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) return <div className="mc-page"><LoadingState message="Loading Mission Control composer..." /></div>;

  return (
    <div className="mc-page">
      <div className="mc-header">
        <div>
          <h1 className="mc-title"><Cpu size={20} aria-hidden="true" /> Command Center</h1>
          <p className="mc-subtitle">Submit a goal to the canonical ABYX runtime with explicit boundaries, budgets, and verification criteria.</p>
        </div>
      </div>

      {error && <ErrorState title="Submission error" error={error} />}

      <div className="mc-grid-2">
        <div className="mc-card">
          <div className="mc-card-header">
            <h2 className="mc-card-title"><FolderGit2 size={15} aria-hidden="true" /> Task & Workspace</h2>
          </div>

          <div className="mc-field">
            <label className="mc-label" htmlFor="mc-workspace">Workspace</label>
            <select
              id="mc-workspace"
              className="mc-select"
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              {workspaces.length === 0 && <option value="default">Default Workspace</option>}
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>{w.name} ({w.path})</option>
              ))}
            </select>
          </div>

          <div className="mc-field">
            <label className="mc-label" htmlFor="mc-goal">Goal</label>
            <textarea
              id="mc-goal"
              className="mc-textarea"
              rows={5}
              placeholder="Describe the engineering task, bug fix, or research objective..."
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
            />
          </div>

          <div className="mc-field">
            <label className="mc-label" htmlFor="mc-criteria">Required Acceptance Criteria (one per line)</label>
            <textarea
              id="mc-criteria"
              className="mc-textarea"
              rows={3}
              placeholder="e.g. All unit tests pass&#10;No wildcard CORS headers remain"
              value={acceptanceCriteria}
              onChange={(e) => setAcceptanceCriteria(e.target.value)}
            />
          </div>

          <div className="mc-field">
            <span className="mc-label"><Paperclip size={11} aria-hidden="true" /> Attach Workspace Context ({attachedFiles.length} selected)</span>
            <div style={{ maxHeight: 110, overflowY: "auto", display: "flex", flexWrap: "wrap", gap: 6 }}>
              {workspaceFiles.length === 0 ? (
                <span className="mc-subtitle">No workspace files listed.</span>
              ) : (
                workspaceFiles.slice(0, 24).map((f) => {
                  const p = typeof f === "string" ? f : (f.path || f.name);
                  const active = attachedFiles.includes(p);
                  return (
                    <button
                      key={p}
                      type="button"
                      className={`mc-tab ${active ? "active" : ""}`}
                      style={{ padding: "3px 8px", fontSize: 11 }}
                      onClick={() => toggleAttachment(p)}
                    >
                      {p}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        <div className="mc-card">
          <div className="mc-card-header">
            <h2 className="mc-card-title"><Shield size={15} aria-hidden="true" /> Execution Policy & Budget</h2>
          </div>

          <div className="mc-field">
            <span className="mc-label">Mode</span>
            <div className="mc-tabs" role="radiogroup" aria-label="Execution Mode">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={mode === m.id}
                  className={`mc-tab ${mode === m.id ? "active" : ""}`}
                  onClick={() => setMode(m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mc-field">
            <label className="mc-label" htmlFor="mc-autonomy">Autonomy Boundary</label>
            <select
              id="mc-autonomy"
              className="mc-select"
              value={autonomy}
              onChange={(e) => setAutonomy(e.target.value)}
            >
              {AUTONOMY_LEVELS.map((a) => (
                <option key={a.id} value={a.id}>{a.label} — {a.desc}</option>
              ))}
            </select>
          </div>

          <div className="mc-grid-2">
            <div className="mc-field">
              <label className="mc-label" htmlFor="mc-strategy">Model Strategy</label>
              <select
                id="mc-strategy"
                className="mc-select"
                value={modelStrategy}
                onChange={(e) => setModelStrategy(e.target.value)}
              >
                <option value="auto">Automatic (MoE → Strata, Dense → Llama)</option>
                <option value="explicit">Explicit Model</option>
              </select>
            </div>

            {modelStrategy === "explicit" && (
              <div className="mc-field">
                <label className="mc-label" htmlFor="mc-explicit-model">Model</label>
                <select
                  id="mc-explicit-model"
                  className="mc-select"
                  value={explicitModel}
                  onChange={(e) => setExplicitModel(e.target.value)}
                >
                  {models.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
            )}
          </div>

          <div className="mc-grid-3">
            <div className="mc-field">
              <label className="mc-label" htmlFor="mc-steps">Max Steps</label>
              <input
                id="mc-steps"
                type="number"
                min={1}
                max={40}
                className="mc-input"
                value={maxSteps}
                onChange={(e) => setMaxSteps(e.target.value)}
              />
            </div>
            <div className="mc-field">
              <label className="mc-label" htmlFor="mc-budget"><DollarSign size={11} aria-hidden="true" /> Budget (USD)</label>
              <input
                id="mc-budget"
                type="number"
                step="0.05"
                min={0}
                placeholder="No cap"
                className="mc-input"
                value={budgetUsd}
                onChange={(e) => setBudgetUsd(e.target.value)}
              />
            </div>
            <div className="mc-field">
              <label className="mc-label" htmlFor="mc-timeout"><Clock size={11} aria-hidden="true" /> Timeout (sec)</label>
              <input
                id="mc-timeout"
                type="number"
                min={10}
                max={1800}
                className="mc-input"
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(e.target.value)}
              />
            </div>
          </div>

          <div className="mc-event-row">
            <div><strong>Expected Approvals:</strong> {expectedApprovals}</div>
            <div style={{ marginTop: 4 }}><strong>Cost Telemetry:</strong> {costEstimateText}</div>
          </div>

          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 4 }}>
            <button
              type="button"
              className="mc-btn mc-btn-secondary"
              disabled={submitting}
              onClick={() => handleSubmit(true)}
            >
              <ListChecks size={14} aria-hidden="true" /> Plan First
            </button>
            <button
              type="button"
              className="mc-btn mc-btn-primary"
              disabled={submitting}
              onClick={() => handleSubmit(false)}
            >
              <Play size={14} aria-hidden="true" /> {submitting ? "Starting..." : "Run Now"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
