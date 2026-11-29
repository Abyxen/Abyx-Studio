/**
 * Centralized Mission Control API Client
 * Single source of truth for all Mission Control HTTP calls, cancellation,
 * and normalized error handling without silent fake fallbacks.
 */

async function requestJson(url, { method = "GET", body = undefined, signal = undefined } = {}) {
  const headers = { Accept: "application/json" };
  const init = { method, headers, signal };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_) {
    data = { ok: false, error: text || `HTTP ${res.status}` };
  }
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

export const missionControlApi = {
  // Runs & Lifecycle
  submitRun: (payload, signal) => requestJson("/api/agent/runs", { method: "POST", body: payload, signal }),
  listRuns: (signal) => requestJson("/api/agent/runs", { signal }),
  getRun: (runId, signal) => requestJson(`/api/agent/runs/${encodeURIComponent(runId)}`, { signal }),
  pauseRun: (runId) => requestJson(`/api/agent/runs/${encodeURIComponent(runId)}/pause`, { method: "POST", body: {} }),
  resumeRun: (runId) => requestJson(`/api/agent/runs/${encodeURIComponent(runId)}/resume`, { method: "POST", body: {} }),
  cancelRun: (runId, reason = "Cancelled by user") =>
    requestJson(`/api/agent/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", body: { reason } }),

  // Approvals
  listApprovals: (signal) => requestJson("/api/agent/approvals", { signal }),
  resolveApproval: (approvalId, approved, reason = "", persist = false) =>
    requestJson("/api/agent/approve", { method: "POST", body: { approvalId, approved, reason, persist } }),

  // Providers & Capabilities
  getProviderCapabilities: (signal) => requestJson("/api/providers/capabilities", { signal }),
  testProviderConnection: (providerId, opts = {}) =>
    requestJson(`/api/providers/${encodeURIComponent(providerId)}/test`, { method: "POST", body: opts }),
  getLlmModels: (signal) => requestJson("/api/llm/models", { signal }),

  // Tools, Skills, MCP, Extensions
  getAgentTools: (signal) => requestJson("/api/agent/tools", { signal }),
  setAgentToolEnabled: (toolId, enabled) =>
    requestJson("/api/agent/tools/toggle", { method: "POST", body: { toolId, enabled } }),
  getSkillsCatalog: (signal) => requestJson("/api/agent/skills", { signal }),
  getMcpServers: (signal) => requestJson("/api/mcp/servers", { signal }),
  getExtensions: (signal) => requestJson("/api/extensions", { signal }),

  // Workspaces, Git & Security
  getWorkspaces: (signal) => requestJson("/api/workspaces", { signal }),
  getSecurityStatus: (signal) => requestJson("/api/security/status", { signal }),
  setSecurityMode: (mode) => requestJson("/api/security/mode", { method: "POST", body: { mode } }),
  getSecurityWorkspaces: (signal) => requestJson("/api/security/workspaces", { signal }),
  listWorkspaceFiles: (signal) => requestJson("/api/files/workspace", { signal }),
  openWorkspaceFile: (filePath) => requestJson("/api/files/open", { method: "POST", body: { path: filePath } }),
  saveWorkspaceFile: (filePath, content) =>
    requestJson("/api/files/save", { method: "POST", body: { path: filePath, content } }),
  computeDiff: (original, modified) =>
    requestJson("/api/files/diff", { method: "POST", body: { original, modified } }),
  runGitExec: (args) => requestJson("/api/git/exec", { method: "POST", body: { args } }),
  runVerification: (steps) => requestJson("/api/verification/verify", { method: "POST", body: { steps } }),

  // Knowledge & Memory
  getMemory: (opts = {}, signal) => {
    const qs = new URLSearchParams();
    if (opts.level) qs.set("level", opts.level);
    if (opts.query) qs.set("query", opts.query);
    return requestJson(`/api/agent/memory${qs.toString() ? `?${qs}` : ""}`, { signal });
  },
  deleteMemory: (id) => requestJson(`/api/agent/memory/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getContextTelemetry: (payload) => requestJson("/api/context/telemetry", { method: "POST", body: payload }),
  compactContext: (payload) => requestJson("/api/context/compact", { method: "POST", body: payload }),

  // Harness & Settings
  getHarnessStatus: (signal) => requestJson("/api/harness/status", { signal }),
  getRuntimeConfig: (signal) => requestJson("/api/harness/runtime-config", { signal }),
  saveRuntimeConfig: (config) => requestJson("/api/harness/runtime-config", { method: "POST", body: config }),
};

export default missionControlApi;
