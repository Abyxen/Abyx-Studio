import React, { useCallback, useEffect, useState } from "react";
import { Server, RefreshCw, CheckCircle2, AlertTriangle, Shield, Globe, HardDrive } from "lucide-react";
import missionControlApi from "../../services/missionControlApi";
import { EmptyState, ErrorState, LoadingState } from "../common/StateViews";
import "../../styles/mission-control.css";

export default function ModelsProvidersView() {
  const [providers, setProviders] = useState([]);
  const [localModels, setLocalModels] = useState([]);
  const [filterScope, setFilterScope] = useState("all");
  const [filterCap, setFilterCap] = useState("all");
  const [testingId, setTestingId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const [capRes, llmRes] = await Promise.all([
        missionControlApi.getProviderCapabilities(),
        missionControlApi.getLlmModels().catch(() => ({ models: [] })),
      ]);
      setProviders(capRes.providers || []);
      setLocalModels(llmRes.models || []);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleTest = async (providerId) => {
    setTestingId(providerId);
    try {
      const res = await missionControlApi.testProviderConnection(providerId);
      setProviders((prev) =>
        prev.map((p) =>
          p.id === providerId
            ? {
                ...p,
                health: res.ok ? "healthy" : "degraded",
                lastCheck: res.checkedAt,
                latencyMs: res.latencyMs,
                lastError: res.error,
                models: res.models?.length ? res.models : p.models,
              }
            : p
        )
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setTestingId(null);
    }
  };

  const filtered = providers.filter((p) => {
    if (filterScope !== "all" && p.classification !== filterScope) return false;
    if (filterCap !== "all" && !p.capabilities?.[filterCap]) return false;
    return true;
  });

  if (loading) return <div className="mc-page"><LoadingState message="Loading provider capability registry..." /></div>;

  return (
    <div className="mc-page">
      <div className="mc-header">
        <div>
          <h1 className="mc-title"><Server size={20} aria-hidden="true" /> Models & Providers</h1>
          <p className="mc-subtitle">Provider-neutral capability registry, credential status, discovered models, and live connection checks.</p>
        </div>
        <button type="button" className="mc-btn mc-btn-secondary" onClick={loadData}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>

      {error && <ErrorState title="Provider registry error" error={error} onRetry={loadData} />}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <div className="mc-tabs" role="group" aria-label="Deployment Scope">
          {["all", "local", "cloud"].map((s) => (
            <button key={s} type="button" className={`mc-tab ${filterScope === s ? "active" : ""}`} onClick={() => setFilterScope(s)}>
              {s === "all" ? "All Scopes" : s === "local" ? "Local" : "Cloud"}
            </button>
          ))}
        </div>
        <div className="mc-tabs" role="group" aria-label="Capability Filter">
          {["all", "tools", "vision", "reasoning"].map((c) => (
            <button key={c} type="button" className={`mc-tab ${filterCap === c ? "active" : ""}`} onClick={() => setFilterCap(c)}>
              {c === "all" ? "All Capabilities" : c.charAt(0).toUpperCase() + c.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {localModels.length > 0 && (
        <div className="mc-card">
          <h2 className="mc-card-title"><HardDrive size={15} aria-hidden="true" /> Local GGUF Models ({localModels.length})</h2>
          <div className="mc-chip-row">
            {localModels.map((m) => (
              <span key={m.filename || m.name} className="mc-chip">
                {m.filename || m.name} {m.size ? `(${m.size})` : ""}
              </span>
            ))}
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyState title="No providers match current filters" description="Adjust scope or capability filters above." />
      ) : (
        <div className="mc-grid-2">
          {filtered.map((p) => (
            <div key={p.id} className="mc-card">
              <div className="mc-card-header">
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14.5, display: "flex", alignItems: "center", gap: 6 }}>
                    {p.classification === "local" ? <HardDrive size={14} aria-hidden="true" /> : <Globe size={14} aria-hidden="true" />}
                    {p.name}
                  </div>
                  <div className="mc-mono" style={{ opacity: 0.72, marginTop: 2 }}>{p.endpoint || "Endpoint configured at runtime"}</div>
                </div>
                <button
                  type="button"
                  className="mc-btn mc-btn-secondary"
                  disabled={testingId === p.id}
                  onClick={() => handleTest(p.id)}
                >
                  {testingId === p.id ? "Testing..." : "Test connection"}
                </button>
              </div>

              <div className="mc-chip-row">
                <span className="mc-chip">
                  {p.health === "healthy" ? <CheckCircle2 size={11} color="#4ade80" aria-hidden="true" /> : <AlertTriangle size={11} aria-hidden="true" />}
                  {" "}Health: {p.health}{p.latencyMs != null ? ` (${p.latencyMs}ms)` : ""}
                </span>
                <span className="mc-chip"><Shield size={11} aria-hidden="true" /> Credential: {p.credentialState}</span>
                <span className="mc-chip">Context: {p.contextWindow?.toLocaleString?.() || p.contextWindow}</span>
                <span className="mc-chip">Availability: {p.availability}</span>
              </div>

              <div className="mc-chip-row">
                {Object.entries(p.capabilities || {}).filter(([, v]) => Boolean(v)).map(([k]) => (
                  <span key={k} className="mc-chip">{k}</span>
                ))}
              </div>

              <div style={{ fontSize: 12, opacity: 0.85 }}>{p.privacyNote}</div>
              {p.lastError && <div style={{ fontSize: 12, color: "#f87171" }}>Last check error: {p.lastError}</div>}
              {p.lastCheck && <div style={{ fontSize: 11, opacity: 0.65 }}>Last checked: {new Date(p.lastCheck).toLocaleString()}</div>}
              {Array.isArray(p.models) && p.models.length > 0 && (
                <div className="mc-chip-row">
                  {p.models.slice(0, 6).map((m) => (
                    <span key={m.id || m.name} className="mc-chip mc-mono">{m.id || m.name}</span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
