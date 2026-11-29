import React, { useCallback, useEffect, useState } from "react";
import { Wrench, RefreshCw, ShieldCheck, Plug, Sparkles, Puzzle } from "lucide-react";
import missionControlApi from "../../services/missionControlApi";
import { EmptyState, ErrorState, LoadingState } from "../common/StateViews";
import "../../styles/mission-control.css";

export default function CapabilitiesView() {
  const [tab, setTab] = useState("tools");
  const [tools, setTools] = useState([]);
  const [skills, setSkills] = useState([]);
  const [mcp, setMcp] = useState({ servers: {}, tools: [], status: {} });
  const [extensions, setExtensions] = useState([]);
  const [policy, setPolicy] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadAll = useCallback(async () => {
    try {
      setLoading(true);
      const [toolsRes, skillsRes, mcpRes, extRes, secRes] = await Promise.all([
        missionControlApi.getAgentTools(),
        missionControlApi.getSkillsCatalog().catch(() => ({ skills: [] })),
        missionControlApi.getMcpServers().catch(() => ({ servers: {}, tools: [], status: {} })),
        missionControlApi.getExtensions().catch(() => ({ extensions: [] })),
        missionControlApi.getSecurityStatus().catch(() => ({})),
      ]);
      setTools(toolsRes.tools || []);
      setSkills(skillsRes.skills || []);
      setMcp({ servers: mcpRes.servers || {}, tools: mcpRes.tools || [], status: mcpRes.status || {} });
      setExtensions(extRes.extensions || []);
      setPolicy(secRes.security || secRes || null);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleToggleTool = async (tool) => {
    try {
      await missionControlApi.setAgentToolEnabled(tool.id, !tool.enabled);
      setTools((prev) => prev.map((t) => (t.id === tool.id ? { ...t, enabled: !t.enabled } : t)));
    } catch (err) {
      setError(err.message);
    }
  };

  if (loading) return <div className="mc-page"><LoadingState message="Loading capabilities, MCP servers, and policies..." /></div>;

  return (
    <div className="mc-page">
      <div className="mc-header">
        <div>
          <h1 className="mc-title"><Wrench size={20} aria-hidden="true" /> Capabilities</h1>
          <p className="mc-subtitle">Registered Tool Gateway schemas, risk levels, skills, server-qualified MCP tools, extensions, and policies.</p>
        </div>
        <button type="button" className="mc-btn mc-btn-secondary" onClick={loadAll}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>

      {error && <ErrorState title="Capability load failed" error={error} onRetry={loadAll} />}

      <div className="mc-tabs" role="tablist" aria-label="Capability Categories">
        {[
          { id: "tools", label: `Tools (${tools.length})` },
          { id: "mcp", label: `MCP (${Object.keys(mcp.servers || {}).length})` },
          { id: "skills", label: `Skills (${skills.length})` },
          { id: "extensions", label: `Extensions (${extensions.length})` },
          { id: "policies", label: "Policies" },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={`mc-tab ${tab === item.id ? "active" : ""}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "tools" && (
        tools.length === 0 ? <EmptyState title="No registered tools" /> : (
          <div className="mc-grid-2">
            {tools.map((t) => (
              <div key={t.id} className="mc-card">
                <div className="mc-card-header">
                  <span className="mc-mono" style={{ fontWeight: 700 }}>{t.id}</span>
                  <button
                    type="button"
                    className={`mc-btn ${t.enabled !== false ? "mc-btn-success" : "mc-btn-secondary"}`}
                    onClick={() => handleToggleTool(t)}
                  >
                    {t.enabled !== false ? "Enabled" : "Disabled"}
                  </button>
                </div>
                <div style={{ fontSize: 12.5 }}>{t.description || "No description"}</div>
                <div className="mc-chip-row">
                  <span className="mc-chip">Risk: {t.riskCategory || "standard"}</span>
                  <span className="mc-chip">Timeout: {t.timeoutMs ? `${t.timeoutMs}ms` : "default (30s)"}</span>
                  <span className="mc-chip">Cancelable: {t.supportsCancellation !== false ? "Yes" : "No"}</span>
                  <span className="mc-chip">Output limit: {t.maxOutputBytes ? `${t.maxOutputBytes}B` : "64KB"}</span>
                  <span className="mc-chip">Source: {t.provenance?.source || "abyx-core"}</span>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {tab === "mcp" && (
        <div className="mc-grid-2">
          <div className="mc-card">
            <h2 className="mc-card-title"><Plug size={15} aria-hidden="true" /> MCP Servers</h2>
            {Object.keys(mcp.servers || {}).length === 0 ? (
              <EmptyState title="No MCP servers configured" />
            ) : (
              Object.entries(mcp.servers).map(([name, cfg]) => (
                <div key={name} className="mc-event-row">
                  <div style={{ display: "flex", justifyContent: "space-between" }}>
                    <strong>{name}</strong>
                    <span className="mc-chip">{mcp.status?.[name]?.connected ? "Connected" : "Disconnected"}</span>
                  </div>
                  <div className="mc-mono" style={{ marginTop: 4, opacity: 0.8 }}>{cfg.command || cfg.url || "stdio"}</div>
                </div>
              ))
            )}
          </div>
          <div className="mc-card">
            <h2 className="mc-card-title"><Wrench size={15} aria-hidden="true" /> Server-Qualified MCP Tools ({mcp.tools.length})</h2>
            {mcp.tools.length === 0 ? (
              <EmptyState title="No MCP tools discovered" description="Connect an MCP server to inspect its tool schemas." />
            ) : (
              mcp.tools.map((t, i) => {
                const fn = t.function || t;
                return (
                  <div key={fn.name || i} className="mc-event-row">
                    <div className="mc-mono" style={{ fontWeight: 700 }}>{fn.name}</div>
                    <div style={{ fontSize: 12, marginTop: 3 }}>{fn.description}</div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {tab === "skills" && (
        skills.length === 0 ? <EmptyState title="No skills loaded" /> : (
          <div className="mc-grid-3">
            {skills.slice(0, 60).map((s) => (
              <div key={s.id || s.name} className="mc-card">
                <div className="mc-card-header">
                  <span style={{ fontWeight: 700 }}><Sparkles size={13} aria-hidden="true" /> {s.name || s.id}</span>
                  <span className="mc-chip">{s.enabled !== false ? "Active" : "Disabled"}</span>
                </div>
                <div style={{ fontSize: 12, opacity: 0.85 }}>{s.description || "Skill module"}</div>
              </div>
            ))}
          </div>
        )
      )}

      {tab === "extensions" && (
        extensions.length === 0 ? <EmptyState title="No extensions installed" /> : (
          <div className="mc-grid-2">
            {extensions.map((ext) => (
              <div key={ext.id || ext.name} className="mc-card">
                <div className="mc-card-header">
                  <span><Puzzle size={14} aria-hidden="true" /> <strong>{ext.name || ext.id}</strong></span>
                  <span className="mc-chip">{ext.enabled !== false ? "Enabled" : "Disabled"}</span>
                </div>
                <div style={{ fontSize: 12 }}>{ext.description || "Extension"}</div>
              </div>
            ))}
          </div>
        )
      )}

      {tab === "policies" && (
        <div className="mc-card">
          <h2 className="mc-card-title"><ShieldCheck size={15} aria-hidden="true" /> Active Policy & Isolation Status</h2>
          <pre className="mc-mono" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{JSON.stringify(policy || {}, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}
