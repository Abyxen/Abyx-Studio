import React from "react";
import { AlertCircle, Inbox, Loader2, RefreshCw } from "lucide-react";

export const RUN_LIFECYCLE_LABELS = {
  created: "Created",
  queued: "Queued",
  pending: "Queued",
  planning: "Planning",
  running: "Running",
  waiting_approval: "Waiting for approval",
  executing_tool: "Executing tool",
  waiting_model: "Waiting for model",
  paused: "Paused",
  cancelling: "Cancelling",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  blocked: "Blocked",
  requires_verification: "Requires verification",
};

const STATUS_STYLE = {
  created: { bg: "rgba(148,163,184,0.16)", color: "#cbd5e1" },
  queued: { bg: "rgba(148,163,184,0.16)", color: "#cbd5e1" },
  pending: { bg: "rgba(148,163,184,0.16)", color: "#cbd5e1" },
  planning: { bg: "rgba(56,189,248,0.16)", color: "#38bdf8" },
  running: { bg: "rgba(59,130,246,0.18)", color: "#60a5fa" },
  waiting_approval: { bg: "rgba(234,179,8,0.18)", color: "#facc15" },
  executing_tool: { bg: "rgba(168,85,247,0.18)", color: "#c084fc" },
  waiting_model: { bg: "rgba(14,165,233,0.18)", color: "#38bdf8" },
  paused: { bg: "rgba(251,146,60,0.18)", color: "#fb923c" },
  cancelling: { bg: "rgba(248,113,113,0.18)", color: "#fca5a5" },
  completed: { bg: "rgba(34,197,94,0.18)", color: "#4ade80" },
  failed: { bg: "rgba(239,68,68,0.18)", color: "#f87171" },
  cancelled: { bg: "rgba(148,163,184,0.16)", color: "#94a3b8" },
  blocked: { bg: "rgba(239,68,68,0.18)", color: "#f87171" },
  requires_verification: { bg: "rgba(234,179,8,0.18)", color: "#facc15" },
};

export function RunStatusBadge({ status }) {
  const key = String(status || "created").toLowerCase();
  const style = STATUS_STYLE[key] || STATUS_STYLE.created;
  const label = RUN_LIFECYCLE_LABELS[key] || status || "Unknown";
  return (
    <span
      role="status"
      aria-label={`Run status: ${label}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "3px 9px",
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 600,
        background: style.bg,
        color: style.color,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </span>
  );
}

export function LoadingState({ message = "Loading..." }) {
  return (
    <div role="status" aria-live="polite" className="mc-state-box">
      <Loader2 size={18} className="spin" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

export function ErrorState({ title = "Request failed", error, onRetry }) {
  return (
    <div role="alert" className="mc-state-box mc-state-error">
      <AlertCircle size={18} aria-hidden="true" />
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 600 }}>{title}</div>
        {error && <div style={{ fontSize: 12, opacity: 0.9, marginTop: 2 }}>{error}</div>}
      </div>
      {onRetry && (
        <button type="button" className="mc-btn mc-btn-secondary" onClick={onRetry}>
          <RefreshCw size={13} aria-hidden="true" /> Retry
        </button>
      )}
    </div>
  );
}

export function EmptyState({ title = "Nothing here yet", description = "" }) {
  return (
    <div className="mc-state-box mc-state-empty">
      <Inbox size={20} aria-hidden="true" />
      <div>
        <div style={{ fontWeight: 600 }}>{title}</div>
        {description && <div style={{ fontSize: 12, opacity: 0.78, marginTop: 2 }}>{description}</div>}
      </div>
    </div>
  );
}
