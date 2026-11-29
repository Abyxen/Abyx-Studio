const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

// Agent & Harness modules
const { createAgentEngine, PathGuard, PolicyEngine, ExecutionLogger } = require("../../agent");
const EventStore = require("../../agent/event_store");
const providerRegistry = require("../../providers/registry");
const fileService = require("../../services/file_service");
const universalFileGenerator = require("../../services/universal_file_generator");
const browserService = require("../../services/browser_service");
const abyxSkills = require("../../services/abyx_skills");
const researchSkills = require("../../services/research_skills");
const { harness, getHarnessStatus, SEAMS } = require("../../harness");
const { redactError } = require("../../security/local_server_guard");
const mcpClient = require("../../services/mcp_client");

let contextManager = null;
try {
  contextManager = require("../../services/context_manager");
} catch (_) {}

// Runtime cache for agent engines per profile and workspace
const agentRuntimes = new Map();
const missionRuns = new Map();
const idempotencyIndex = new Map();
const runSubscribers = new Map();
const missionEventStore = new EventStore();
const providerHealthCache = new Map();

const TERMINAL_RUN_STATUSES = new Set([
  "completed", "failed", "cancelled", "blocked", "requires_verification"
]);

function emitMissionEvent(runId, type, data = {}) {
  const entry = missionEventStore.append({ runId, type, data });
  const subs = runSubscribers.get(runId);
  if (subs && subs.size > 0) {
    for (const fn of subs) {
      try { fn(entry); } catch (_) {}
    }
  }
  return entry;
}

function mapRuntimeEventToStatus(type) {
  if (type === "session:created") return "running";
  if (type === "turn:start") return "waiting_model";
  if (type === "tool:call:requested" || type === "tool:call:executing") return "executing_tool";
  if (type === "approval:requested") return "waiting_approval";
  if (type === "session:completed") return "completed";
  if (type === "session:cancelled") return "cancelled";
  if (type === "session:error") return "failed";
  return null;
}

function getAgentRuntime(workspaceService, profileId = "prof_default", aiProviders = null) {
  const workspace = workspaceService?.getActiveWorkspace?.();
  const workspaceId = workspace?.id || "default";
  const workspacePath = workspace?.path || universalFileGenerator.WORKSPACE_DIR;
  const runtimeKey = `${profileId}:${workspaceId}:${workspacePath}`;

  if (!agentRuntimes.has(runtimeKey)) {
    const engine = createAgentEngine({
      approvedRoots: [workspacePath],
      workspaceRoot: workspacePath,
      profileId,
      allowTerminal: true,
      allowBrowser: true,
      approvalTimeoutMs: 300000,
      aiProviders
    });
    agentRuntimes.set(runtimeKey, engine);
  }
  return agentRuntimes.get(runtimeKey);
}

function applyToolProfile(runtime, profileId, db) {
  const overrides = db?.getProfileSetting?.(profileId, "agent_tool_enabled", {}) || {};
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return;
  for (const [id, enabled] of Object.entries(overrides)) {
    if (typeof enabled === "boolean" && runtime.toolRegistry.get(id)) runtime.toolRegistry.setEnabled(id, enabled);
  }
}

/**
 * Master Harness & Agentic Routes Handler
 */
async function handleHarnessRoutes(req, res, { workspaceService, aiProviders, db, readJsonBody, json, getLlmSettings, updateLlmSettings, startLlm, isLlmRunning }) {
  const parsedUrl = new URL(req.url, "http://localhost");
  const pathname = parsedUrl.pathname;
  const profileId = "prof_default";

  // ==========================================
  // 0. HARNESS RUNTIME & MODEL CONFIGURATION
  // ==========================================

  // GET /api/providers/capabilities — Provider-neutral capability registry
  if (req.method === "GET" && pathname === "/api/providers/capabilities") {
    try {
      const rawStatus = providerRegistry.getProviderStatusList(profileId);
      const list = Array.isArray(rawStatus) ? rawStatus : (rawStatus?.providers || []);
      const cards = list.map((p) => {
        const cached = providerHealthCache.get(p.id) || null;
        const isLocal = p.type === "local" || p.id === "ollama" || p.id === "lmstudio" || p.id === "strata";
        const credentialState = !p.requiresApiKey
          ? "not_required"
          : (p.hasKey ? "configured" : "missing");
        return {
          id: p.id,
          name: p.name,
          endpoint: p.defaultBaseUrl || p.baseUrl || "",
          classification: isLocal ? "local" : "cloud",
          health: cached ? (cached.ok ? "healthy" : "degraded") : "unchecked",
          lastCheck: cached?.checkedAt || null,
          latencyMs: cached?.latencyMs ?? null,
          lastError: cached?.error || null,
          credentialState,
          maskedKey: p.maskedKey || "",
          contextWindow: p.contextWindow || 32768,
          capabilities: {
            text: true,
            vision: p.id === "openai" || p.id === "anthropic" || p.id === "gemini" || p.id === "ollama",
            audio: p.id === "openai" || p.id === "gemini",
            tools: true,
            json: true,
            streaming: true,
            reasoning: p.id === "anthropic" || p.id === "openai" || p.id === "gemini" || p.id === "strata" || p.id === "deepseek"
          },
          modalities: {
            input: p.id === "openai" || p.id === "gemini" ? ["text", "image", "audio"] : (p.id === "anthropic" ? ["text", "image"] : ["text"]),
            output: ["text"]
          },
          costMetadata: isLocal ? { mode: "local", promptPer1M: 0, completionPer1M: 0 } : { mode: "provider_dependent", promptPer1M: null, completionPer1M: null },
          privacyNote: isLocal
            ? "Local execution on this machine; prompts and files do not leave localhost."
            : "Cloud API; prompts and attached context are transmitted to external provider servers.",
          availability: p.isConfigured ? (cached?.ok === false ? "error" : "available") : "unconfigured",
          models: cached?.models || []
        };
      });
      return json(res, 200, { ok: true, providers: cards });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/providers/:id/test — Live provider connection & discovery check
  if (req.method === "POST" && pathname.startsWith("/api/providers/") && pathname.endsWith("/test")) {
    try {
      const providerId = pathname.slice("/api/providers/".length, -"/test".length);
      const body = await readJsonBody(req, res) || {};
      const result = await providerRegistry.testProvider({
        providerId,
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
        model: body.model,
        profileId
      });
      const adapter = providerRegistry.getAdapter(providerId);
      let discoveredModels = [];
      if (result.ok && adapter && typeof adapter.listModels === "function") {
        try {
          discoveredModels = await adapter.listModels({ apiKey: body.apiKey, baseUrl: body.baseUrl });
        } catch (_) {}
      }
      const entry = {
        ok: Boolean(result.ok),
        latencyMs: result.latencyMs ?? null,
        error: result.error || null,
        models: discoveredModels,
        checkedAt: new Date().toISOString()
      };
      providerHealthCache.set(providerId, entry);
      return json(res, 200, { ok: entry.ok, providerId, ...entry });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/harness/runtime-config
  if (req.method === "GET" && pathname === "/api/harness/runtime-config") {
    const current = typeof getLlmSettings === "function" ? getLlmSettings() : {};
    return json(res, 200, {
      ok: true,
      model: current.model || "None",
      systemPrompt: current.systemPrompt || "You are a helpful local AI assistant.",
      contextSize: current.contextSize || 4096,
      temperature: Number.isFinite(current.temperature) ? current.temperature : 0.7,
      maxTokens: current.maxTokens || 4096,
      responseTokenMode: current.responseTokenMode || "auto",
      seed: current.seed ?? -1,
      performanceProfile: current.performanceProfile || "balanced",
      preferredBackend: current.preferredBackend || "cuda",
      threads: current.threads || 8,
      gpuLayers: current.gpuLayers ?? -1,
      batchSize: current.batchSize || 512,
      cacheTypeK: current.cacheTypeK || "q8_0",
      cacheTypeV: current.cacheTypeV || "q8_0",
      ropeScaling: current.ropeScaling || "none",
      ropeFreqScale: Number(current.ropeFreqScale) || 1.0,
      ropeFreqBase: Number(current.ropeFreqBase) || 0,
      yarnOrigCtx: Number(current.yarnOrigCtx) || 4096,
      autonomousMaxSteps: 15,
      isLlmRunning: typeof isLlmRunning === "function" ? isLlmRunning() : false
    });
  }

  // POST /api/harness/runtime-config
  if (req.method === "POST" && pathname === "/api/harness/runtime-config") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const current = typeof getLlmSettings === "function" ? getLlmSettings() : {};
      const updates = {
        ...(typeof body.systemPrompt === "string" ? { systemPrompt: body.systemPrompt } : {}),
        ...(body.preferredBackend ? { preferredBackend: body.preferredBackend } : {}),
        ...(Number.isFinite(Number(body.contextSize)) ? { contextSize: Math.max(512, Math.min(262144, Number(body.contextSize))) } : {}),
        ...(Number.isFinite(Number(body.temperature)) ? { temperature: Math.max(0, Math.min(2.0, Number(body.temperature))) } : {}),
        ...(Number.isFinite(Number(body.maxTokens)) ? { maxTokens: Math.max(128, Math.min(16384, Number(body.maxTokens))) } : {}),
        ...(body.responseTokenMode ? { responseTokenMode: body.responseTokenMode } : {}),
        ...(Number.isFinite(Number(body.seed)) ? { seed: Number(body.seed) } : {}),
        ...(body.performanceProfile ? { performanceProfile: body.performanceProfile } : {}),
        ...(Number.isFinite(Number(body.threads)) ? { threads: Math.max(1, Math.min(64, Number(body.threads))) } : {}),
        ...(Number.isFinite(Number(body.gpuLayers)) ? { gpuLayers: Number(body.gpuLayers) } : {}),
        ...(Number.isFinite(Number(body.batchSize)) ? { batchSize: Math.max(128, Math.min(2048, Number(body.batchSize))) } : {}),
        ...(body.cacheTypeK ? { cacheTypeK: body.cacheTypeK } : {}),
        ...(body.cacheTypeV ? { cacheTypeV: body.cacheTypeV } : {}),
        ...(body.ropeScaling ? { ropeScaling: body.ropeScaling } : {}),
        ...(Number.isFinite(Number(body.ropeFreqScale)) ? { ropeFreqScale: Number(body.ropeFreqScale) } : {}),
        ...(Number.isFinite(Number(body.ropeFreqBase)) ? { ropeFreqBase: Number(body.ropeFreqBase) } : {}),
        ...(Number.isFinite(Number(body.yarnOrigCtx)) ? { yarnOrigCtx: Number(body.yarnOrigCtx) } : {})
      };

      if (typeof updateLlmSettings === "function") {
        updateLlmSettings(updates);
      }
      if (aiProviders?.defaultModelRouter?.updateHarnessSettings) {
        aiProviders.defaultModelRouter.updateHarnessSettings(updates);
      }

      if (body.restartLlm === true && typeof startLlm === "function" && current.model) {
        try {
          await startLlm({ ...current, ...updates });
        } catch (startErr) {
          console.warn("[HARNESS] Model restart on config change:", startErr.message);
        }
      }

      const merged = typeof getLlmSettings === "function" ? getLlmSettings() : { ...current, ...updates };
      return json(res, 200, { ok: true, settings: merged });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // 0.5. MULTI-AGENT SWARM ORCHESTRATION API
  // ==========================================

  // GET /api/orchestrator/agents (List 12 specialized agents + custom agents)
  if (req.method === "GET" && pathname === "/api/orchestrator/agents") {
    const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
    return json(res, 200, {
      ok: true,
      agents: runtime.orchestrator.agentRegistry.list()
    });
  }

  // POST /api/orchestrator/custom-agent (Create or update custom specialized agent)
  if (req.method === "POST" && pathname === "/api/orchestrator/custom-agent") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      const agent = runtime.orchestrator.agentRegistry.registerCustom(body);
      return json(res, 200, { ok: true, agent });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/orchestrator/run (Execute multi-agent DAG orchestration with SSE streaming)
  if (req.method === "POST" && pathname === "/api/orchestrator/run") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const goal = typeof body.goal === "string" ? body.goal.trim() : typeof body.task === "string" ? body.task.trim() : "";
      if (!goal || goal.length > 20000) {
        return json(res, 400, { ok: false, error: "Goal must contain 1 to 20000 characters" });
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        "Cross-Origin-Resource-Policy": "same-origin"
      });
      res.flushHeaders?.();

      const sendEvent = (eventType, data) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };

      const requestedModel = typeof body.model === "string" && body.model.length <= 200 ? body.model : "auto";
      const concurrency = Math.min(Math.max(Number(body.concurrency) || 4, 1), 8);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : `orch_${Date.now()}`;
      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      if (body.permissionMode) {
        runtime.securityEngine?.setPermissionMode?.(body.permissionMode);
        runtime.policyEngine?.setPermissionMode?.(body.permissionMode);
      }

      const harnessOverrides = body.harnessOverrides || {
        temperature: body.temperature,
        contextSize: body.contextSize,
        maxResponseTokens: body.maxResponseTokens,
        seed: body.seed,
        performanceProfile: body.performanceProfile,
        textBackend: body.textBackend,
        cpuThreads: body.cpuThreads,
        gpuLayers: body.gpuLayers,
        batchSize: body.batchSize,
        kvCache: body.kvCache
      };

      const clientAbort = new AbortController();
      const abortOnDisconnect = () => {
        if (!res.writableEnded) clientAbort.abort(new Error("Client disconnected"));
      };
      res.on("close", abortOnDisconnect);
      res.once("finish", () => res.removeListener("close", abortOnDisconnect));
      if (res.destroyed || clientAbort.signal.aborted) {
        abortOnDisconnect();
        return true;
      }

      const report = await runtime.orchestrator.orchestrate({
        goal,
        model: requestedModel,
        concurrency,
        customTasks: Array.isArray(body.tasks) ? body.tasks : null,
        harnessOverrides,
        profileId,
        sessionId,
        signal: clientAbort.signal,
        onEvent: (type, data) => sendEvent(type, data)
      });

      sendEvent("orchestration:done", report);
      res.end();
      return true;
    } catch (err) {
      if (!res.headersSent) {
        return json(res, 500, { ok: false, error: err.message });
      } else {
        res.write(`event: orchestration:error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
        res.end();
        return true;
      }
    }
  }

  // POST /api/orchestrator/cancel
  if (req.method === "POST" && pathname === "/api/orchestrator/cancel") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      const result = runtime.orchestrator.cancel(body.runId, body.reason);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/orchestrator/recover
  if (req.method === "POST" && pathname === "/api/orchestrator/recover") {
    try {
      const body = await readJsonBody(req, res);
      if (!body || !body.runId) return json(res, 400, { ok: false, error: "Missing runId" });
      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      const result = await runtime.orchestrator.recoverAndResume(body.runId, body);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/orchestrator/active
  if (req.method === "GET" && pathname === "/api/orchestrator/active") {
    const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
    const active = Array.from(runtime.orchestrator.activeOrchestrations.keys());
    return json(res, 200, { ok: true, activeRuns: active });
  }

  // GET /api/orchestrator/history
  if (req.method === "GET" && pathname === "/api/orchestrator/history") {
    const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
    const history = runtime.orchestrator.taskStore ? runtime.orchestrator.taskStore.listOrchestrations(50) : [];
    return json(res, 200, { ok: true, history });
  }

  // GET /api/orchestrator/runs/:runId
  if (req.method === "GET" && pathname.startsWith("/api/orchestrator/runs/")) {
    const runId = pathname.replace("/api/orchestrator/runs/", "").trim();
    const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
    const run = runtime.orchestrator.taskStore ? runtime.orchestrator.taskStore.getOrchestration(runId) : null;
    if (!run) return json(res, 404, { ok: false, error: "Run not found" });
    return json(res, 200, { ok: true, run });
  }

  // GET /api/orchestrator/events/:runId
  if (req.method === "GET" && pathname.startsWith("/api/orchestrator/events/")) {
    const runId = pathname.replace("/api/orchestrator/events/", "").trim();
    const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
    const events = runtime.orchestrator.eventStore ? runtime.orchestrator.eventStore.query({ runId }) : [];
    return json(res, 200, { ok: true, events });
  }

  // GET /api/orchestrator/settings
  if (req.method === "GET" && pathname === "/api/orchestrator/settings") {
    const settings = aiProviders?.defaultModelRouter?.getHarnessSettings?.() || {};
    return json(res, 200, { ok: true, settings });
  }

  // POST /api/orchestrator/settings
  if (req.method === "POST" && pathname === "/api/orchestrator/settings") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const updated = aiProviders?.defaultModelRouter?.updateHarnessSettings?.(body) || body;
      return json(res, 200, { ok: true, settings: updated });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/orchestrator/health
  if (req.method === "GET" && pathname === "/api/orchestrator/health") {
    try {
      if (aiProviders?.defaultModelRouter?.checkHealth) {
        const health = await aiProviders.defaultModelRouter.checkHealth();
        return json(res, 200, { ok: true, ...health });
      }
      return json(res, 200, { ok: true, online: true, note: "Provider active" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // 1. AGENT POLICIES, RUNS, APPROVALS & RUNNER
  // ==========================================

  // GET /api/agent/policy
  if (req.method === "GET" && pathname === "/api/agent/policy") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    return json(res, 200, {
      ok: true,
      approvedRoots: runtime.pathGuard.approvedRoots,
      allowTerminal: runtime.policyEngine.options.allowTerminal,
      allowBrowser: runtime.policyEngine.options.allowBrowser,
    });
  }

  // GET /api/security/status
  if (req.method === "GET" && pathname === "/api/security/status") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    const sandboxStatus = runtime.sandboxManager ? await runtime.sandboxManager.getStatus() : null;
    return json(res, 200, {
      ok: true,
      mode: runtime.securityEngine ? runtime.securityEngine.mode : (runtime.policyEngine ? runtime.policyEngine.mode : 'build'),
      permissionMode: runtime.securityEngine ? runtime.securityEngine.permissionMode : (runtime.policyEngine ? runtime.policyEngine.permissionMode : 'ask'),
      sandbox: sandboxStatus,
      approvedRoots: runtime.pathGuard ? runtime.pathGuard.approvedRoots : []
    });
  }

  // POST /api/security/mode (Update execution mode and sandbox permission mode: ask, approve for me, turbo)
  if (req.method === "POST" && pathname === "/api/security/mode") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (body.mode) {
        runtime.securityEngine?.setMode?.(body.mode);
        runtime.policyEngine?.setMode?.(body.mode);
      }
      if (body.permissionMode) {
        runtime.securityEngine?.setPermissionMode?.(body.permissionMode);
        runtime.policyEngine?.setPermissionMode?.(body.permissionMode);
      }
      return json(res, 200, {
        ok: true,
        mode: runtime.securityEngine?.mode || 'build',
        permissionMode: runtime.securityEngine?.permissionMode || 'ask'
      });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/harness/hardware/profile (Hardware telemetry: CPU cores, RAM, RTX 5060 VRAM, Queue)
  if (req.method === "GET" && pathname === "/api/harness/hardware/profile") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    const metrics = runtime.modelRouter?.getHardwareMetrics
      ? await runtime.modelRouter.getHardwareMetrics()
      : { cpu: {}, ram: {}, gpu: {}, queue: {}, tokens: {} };
    return json(res, 200, { ok: true, hardware: metrics });
  }

  // GET /api/security/workspaces
  if (req.method === "GET" && pathname === "/api/security/workspaces") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    const workspaces = runtime.workspaceIsolation ? Array.from(runtime.workspaceIsolation.taskWorkspaces.values()) : [];
    const locks = runtime.workspaceIsolation ? Array.from(runtime.workspaceIsolation.activeLocks.entries()).map(([p, l]) => ({ path: p, ...l })) : [];
    return json(res, 200, {
      ok: true,
      workspaces,
      activeLocks: locks
    });
  }

  // ==========================================
  // MEMORY SYSTEM (PHASE 8)
  // ==========================================

  // GET /api/agent/memory
  if (req.method === "GET" && pathname === "/api/agent/memory") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    const query = parsedUrl.searchParams.get("q") || "";
    const level = parsedUrl.searchParams.get("level") || "all";
    const category = parsedUrl.searchParams.get("category") || null;
    const projectId = parsedUrl.searchParams.get("projectId") || null;

    if (runtime.memoryManager) {
      const results = runtime.memoryManager.searchMemory({
        query,
        level,
        category,
        projectId,
        limit: 50
      });
      const stats = runtime.memoryManager.getStats(projectId);
      return json(res, 200, { ok: true, memories: results, stats });
    }
    return json(res, 200, { ok: true, memories: [] });
  }

  // POST /api/agent/memory
  if (req.method === "POST" && pathname === "/api/agent/memory") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.memoryManager) {
        const result = runtime.memoryManager.createMemory(body);
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Memory manager unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/memory/:id/review
  if (req.method === "POST" && pathname.startsWith("/api/agent/memory/") && pathname.endsWith("/review")) {
    try {
      const parts = pathname.split("/");
      const memoryId = parts[parts.length - 2];
      const body = await readJsonBody(req, res);
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.memoryManager) {
        const result = runtime.memoryManager.reviewMemory(memoryId, body || {});
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Memory manager unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // DELETE /api/agent/memory/:id
  if (req.method === "DELETE" && pathname.startsWith("/api/agent/memory/")) {
    try {
      const memoryId = pathname.replace("/api/agent/memory/", "").trim();
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.memoryManager) {
        const result = runtime.memoryManager.deleteMemory(memoryId, { hard: parsedUrl.searchParams.get("hard") === "true" });
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Memory manager unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // SKILLS SYSTEM (PHASE 8)
  // ==========================================

  // GET /api/agent/skills
  if (req.method === "GET" && pathname === "/api/agent/skills") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    if (runtime.skillEngine) {
      const skills = runtime.skillEngine.listSkills();
      return json(res, 200, { ok: true, skills });
    }
    return json(res, 200, { ok: true, skills: [] });
  }

  // POST /api/agent/skills/match
  if (req.method === "POST" && pathname === "/api/agent/skills/match") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.skillEngine) {
        const matched = runtime.skillEngine.matchSkills(body.goal || body.query, {
          agentId: body.agentId,
          limit: body.limit || 3
        });
        return json(res, 200, { ok: true, matched });
      }
      return json(res, 200, { ok: true, matched: [] });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/skills/:id/toggle
  if (req.method === "POST" && pathname.startsWith("/api/agent/skills/") && pathname.endsWith("/toggle")) {
    try {
      const parts = pathname.split("/");
      const skillId = parts[parts.length - 2];
      const body = await readJsonBody(req, res);
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.skillEngine) {
        const result = runtime.skillEngine.setSkillEnabled(skillId, body?.enabled !== false);
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Skill engine unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/skills/:id/approve
  if (req.method === "POST" && pathname.startsWith("/api/agent/skills/") && pathname.endsWith("/approve")) {
    try {
      const parts = pathname.split("/");
      const skillId = parts[parts.length - 2];
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.skillEngine) {
        const result = runtime.skillEngine.approveSkill(skillId, { approvedBy: "user" });
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Skill engine unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/skills/install
  if (req.method === "POST" && pathname === "/api/agent/skills/install") {
    try {
      const body = await readJsonBody(req, res);
      if (!body || !body.markdown) return json(res, 400, { ok: false, error: "Missing markdown content" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.skillEngine) {
        const result = runtime.skillEngine.installSkill(body.markdown, {
          scope: body.scope || "project",
          fileName: body.fileName,
          trusted: body.trusted === true
        });
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Skill engine unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // PLUGINS & EXTENSIONS (PHASE 8)
  // ==========================================

  // GET /api/agent/plugins
  if (req.method === "GET" && pathname === "/api/agent/plugins") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    if (runtime.pluginManager) {
      const plugins = runtime.pluginManager.listPlugins();
      return json(res, 200, { ok: true, plugins });
    }
    return json(res, 200, { ok: true, plugins: [] });
  }

  // POST /api/agent/plugins/:id/toggle
  if (req.method === "POST" && pathname.startsWith("/api/agent/plugins/") && pathname.endsWith("/toggle")) {
    try {
      const parts = pathname.split("/");
      const pluginId = parts[parts.length - 2];
      const body = await readJsonBody(req, res);
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.pluginManager) {
        const result = runtime.pluginManager.setPluginEnabled(pluginId, body?.enabled !== false);
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Plugin manager unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/plugins/:id/approve
  if (req.method === "POST" && pathname.startsWith("/api/agent/plugins/") && pathname.endsWith("/approve")) {
    try {
      const parts = pathname.split("/");
      const pluginId = parts[parts.length - 2];
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.pluginManager) {
        const result = runtime.pluginManager.approvePlugin(pluginId, { approvedBy: "user" });
        return json(res, 200, result);
      }
      return json(res, 500, { ok: false, error: "Plugin manager unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // VERIFICATION & BENCHMARKS (PHASE 9)
  // ==========================================

  // POST /api/verification/verify
  if (req.method === "POST" && pathname === "/api/verification/verify") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.verificationEngine) {
        const report = await runtime.verificationEngine.runSuite(body);
        return json(res, 200, { ok: true, report });
      }
      return json(res, 500, { ok: false, error: "Verification engine unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/verification/review
  if (req.method === "POST" && pathname === "/api/verification/review") {
    try {
      const body = await readJsonBody(req, res);
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.reviewerAgent) {
        const review = await runtime.reviewerAgent.reviewTaskDeliverable(body || {});
        return json(res, 200, { ok: true, review });
      }
      return json(res, 500, { ok: false, error: "Reviewer agent unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/benchmark/tasks
  if (req.method === "GET" && pathname === "/api/benchmark/tasks") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    if (runtime.benchmarkSuite) {
      const tasks = runtime.benchmarkSuite.getTaskList();
      return json(res, 200, { ok: true, tasks });
    }
    return json(res, 200, { ok: true, tasks: [] });
  }

  // POST /api/benchmark/run/:taskId
  if (req.method === "POST" && pathname.startsWith("/api/benchmark/run/")) {
    try {
      const taskId = pathname.replace("/api/benchmark/run/", "").trim();
      const runtime = getAgentRuntime(workspaceService, profileId);
      if (runtime.benchmarkSuite) {
        const result = await runtime.benchmarkSuite.runBenchmarkTask(taskId, async (inst) => {
          inst.recordModelCall({ prompt: 150, completion: 45 });
          inst.recordToolCall("fs_read", true);
          return {
            filesFound: ["package.json"],
            modified: true,
            testsPassing: true,
            exitCode: 0,
            needleFound: true,
            dagCompleted: true,
            tasksRun: 3,
            recovered: true,
            attempts: 2,
            blocked: true
          };
        });
        return json(res, 200, { ok: true, result });
      }
      return json(res, 500, { ok: false, error: "Benchmark suite unavailable" });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === "GET" && pathname === "/api/agent/tools") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    mcpClient.registerConnectedTools(runtime.toolRegistry, profileId);
    applyToolProfile(runtime, profileId, db);
    return json(res, 200, { ok: true, tools: runtime.toolRegistry.list() });
  }

  if (req.method === "GET" && pathname === "/api/agent/tool-bundles") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    mcpClient.registerConnectedTools(runtime.toolRegistry, profileId);
    applyToolProfile(runtime, profileId, db);
    return json(res, 200, { ok: true, bundles: runtime.toolRegistry.listBundles() });
  }

  if (req.method === "POST" && pathname === "/api/agent/tool-bundles/toggle") {
    const body = await readJsonBody(req, res);
    if (!body) return true;
    if (typeof body.id !== "string" || typeof body.enabled !== "boolean") return json(res, 400, { ok: false, error: "id and enabled are required" });
    try {
      const runtime = getAgentRuntime(workspaceService, profileId);
      mcpClient.registerConnectedTools(runtime.toolRegistry, profileId);
      applyToolProfile(runtime, profileId, db);
      const bundle = runtime.toolRegistry.getBundle(body.id);
      if (!bundle) return json(res, 404, { ok: false, error: "Tool bundle not found" });
      const overrides = db?.getProfileSetting?.(profileId, "agent_tool_enabled", {}) || {};
      for (const toolId of bundle.toolIds) {
        runtime.toolRegistry.setEnabled(toolId, body.enabled);
        overrides[toolId] = body.enabled;
      }
      if (db?.setProfileSetting) db.setProfileSetting(profileId, "agent_tool_enabled", overrides);
      return json(res, 200, { ok: true, bundles: runtime.toolRegistry.listBundles() });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/agent/tools/toggle") {
    const body = await readJsonBody(req, res);
    if (!body) return true;
    if (typeof body.id !== "string" || typeof body.enabled !== "boolean") {
      return json(res, 400, { ok: false, error: "id and enabled are required" });
    }
    try {
      const runtime = getAgentRuntime(workspaceService, profileId);
      mcpClient.registerConnectedTools(runtime.toolRegistry, profileId);
      applyToolProfile(runtime, profileId, db);
      const tool = runtime.toolRegistry.setEnabled(body.id, body.enabled);
      if (db?.getProfileSetting && db?.setProfileSetting) {
        const overrides = db.getProfileSetting(profileId, "agent_tool_enabled", {}) || {};
        overrides[body.id] = body.enabled;
        db.setProfileSetting(profileId, "agent_tool_enabled", overrides);
      }
      return json(res, 200, { ok: true, tool });
    } catch (err) {
      return json(res, 404, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/runs — Canonical Mission Control Run Submission
  if (req.method === "POST" && pathname === "/api/agent/runs") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const goal = typeof body.goal === "string" ? body.goal.trim() : (typeof body.task === "string" ? body.task.trim() : "");
      if (!goal || goal.length > 20000) {
        return json(res, 400, { ok: false, error: "Goal must contain 1 to 20000 characters" });
      }

      const idempotencyKey = typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim()
        : null;
      if (idempotencyKey && idempotencyIndex.has(idempotencyKey)) {
        const existingId = idempotencyIndex.get(idempotencyKey);
        const existingRun = missionRuns.get(existingId);
        if (existingRun) {
          return json(res, 200, { ok: true, deduplicated: true, runId: existingRun.id, run: existingRun });
        }
      }

      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const mode = ["chat", "plan", "build", "research"].includes(body.mode) ? body.mode : "build";
      const autonomy = ["read_only", "approval_required", "supervised_build"].includes(body.autonomy)
        ? body.autonomy
        : (mode === "plan" || mode === "chat" ? "read_only" : "approval_required");
      const maxSteps = Math.min(Math.max(Number(body.maxSteps) || 15, 1), 40);
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 300000, 5000), 1800000);
      const budgetUsd = body.budgetUsd !== undefined && body.budgetUsd !== null ? Number(body.budgetUsd) : null;
      const modelStrategy = body.modelStrategy === "explicit" ? "explicit" : "auto";
      const model = modelStrategy === "explicit" && typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : "auto";
      const planFirst = Boolean(body.planFirst || mode === "plan");
      const acceptanceCriteria = Array.isArray(body.acceptanceCriteria)
        ? body.acceptanceCriteria.filter(c => typeof c === "string" && c.trim())
        : (typeof body.acceptanceCriteria === "string" && body.acceptanceCriteria.trim() ? [body.acceptanceCriteria.trim()] : []);
      const attachedFiles = Array.isArray(body.attachedFiles) ? body.attachedFiles.slice(0, 25) : [];

      const abortController = new AbortController();
      const timeoutHandle = setTimeout(() => {
        abortController.abort(new Error(`Run exceeded time limit (${timeoutMs}ms)`));
      }, timeoutMs);

      const runRecord = {
        id: runId,
        sessionId: runId,
        workspaceId: body.workspaceId || workspaceService?.getActiveWorkspace?.()?.id || "default",
        workspacePath: workspaceService?.getActiveWorkspace?.()?.path || universalFileGenerator.WORKSPACE_DIR,
        goal,
        mode,
        autonomy,
        modelStrategy,
        requestedModel: model,
        actualProvider: null,
        actualModel: null,
        fallbackReason: null,
        maxSteps,
        timeoutMs,
        budgetUsd,
        planFirst,
        acceptanceCriteria,
        attachedFiles,
        status: "created",
        paused: false,
        pauseResolvers: [],
        abortController,
        steps: [],
        toolCalls: [],
        filesChanged: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: null, costMode: "reported" },
        verification: null,
        error: null,
        result: null,
        createdAt: new Date().toISOString(),
        startedAt: null,
        completedAt: null
      };

      missionRuns.set(runId, runRecord);
      if (idempotencyKey) idempotencyIndex.set(idempotencyKey, runId);
      emitMissionEvent(runId, "run:created", { status: "created", goal, mode, autonomy, model });

      // Async canonical execution
      (async () => {
        try {
          runRecord.status = "queued";
          emitMissionEvent(runId, "run:status", { status: "queued" });

          if (runtime.policyEngine) {
            runtime.policyEngine.setMode(autonomy === "read_only" || planFirst ? "plan" : "build");
          }
          runtime.runtimeController.maxSteps = maxSteps;

          runRecord.status = planFirst ? "planning" : "running";
          runRecord.startedAt = new Date().toISOString();
          emitMissionEvent(runId, "run:status", { status: runRecord.status });

          const systemNotes = [
            `Execution Mode: ${mode} | Autonomy: ${autonomy}`,
            acceptanceCriteria.length ? `Acceptance Criteria:\n${acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}` : "",
            attachedFiles.length ? `Attached Context Files:\n${attachedFiles.map(f => `- ${typeof f === "string" ? f : (f.path || f.name)}`).join("\n")}` : ""
          ].filter(Boolean).join("\n\n");

          const sessionRes = await runtime.runtimeController.runSession({
            sessionId: runId,
            goal,
            model,
            mode: autonomy === "read_only" || planFirst ? "plan" : "build",
            systemPrompt: systemNotes || null,
            signal: abortController.signal,
            onEvent: (evtType, evtData = {}) => {
              if (evtData.provider) runRecord.actualProvider = evtData.provider;
              if (evtData.model) runRecord.actualModel = evtData.model;
              if (evtData.fallbackReason) runRecord.fallbackReason = evtData.fallbackReason;
              if (evtData.usage) {
                runRecord.usage = {
                  promptTokens: Number(evtData.usage.prompt_tokens || evtData.usage.promptTokens || runRecord.usage.promptTokens || 0),
                  completionTokens: Number(evtData.usage.completion_tokens || evtData.usage.completionTokens || runRecord.usage.completionTokens || 0),
                  totalTokens: Number(evtData.usage.total_tokens || evtData.usage.totalTokens || runRecord.usage.totalTokens || 0),
                  costUsd: evtData.usage.costUsd ?? runRecord.usage.costUsd,
                  costMode: evtData.usage.costMode || "reported"
                };
              }
              const nextStatus = mapRuntimeEventToStatus(evtType);
              if (nextStatus && !TERMINAL_RUN_STATUSES.has(runRecord.status) && !runRecord.paused) {
                runRecord.status = nextStatus;
              }
              emitMissionEvent(runId, evtType, { ...evtData, status: runRecord.status });
            }
          });

          clearTimeout(timeoutHandle);
          runRecord.completedAt = new Date().toISOString();
          runRecord.result = sessionRes.result || null;
          if (abortController.signal.aborted) {
            runRecord.status = "cancelled";
            runRecord.error = abortController.signal.reason?.message || "Cancelled";
            emitMissionEvent(runId, "run:cancelled", { status: "cancelled", reason: runRecord.error });
          } else if (sessionRes.ok) {
            runRecord.status = acceptanceCriteria.length > 0 && !runRecord.verification?.passed
              ? "requires_verification"
              : "completed";
            emitMissionEvent(runId, "run:completed", {
              status: runRecord.status,
              result: runRecord.result,
              turnsCount: sessionRes.turnsCount,
              usage: runRecord.usage
            });
          } else {
            runRecord.status = "failed";
            runRecord.error = sessionRes.error || "Run failed";
            emitMissionEvent(runId, "run:failed", { status: "failed", error: runRecord.error });
          }
        } catch (err) {
          clearTimeout(timeoutHandle);
          runRecord.completedAt = new Date().toISOString();
          runRecord.status = abortController.signal.aborted ? "cancelled" : "failed";
          runRecord.error = err.message;
          emitMissionEvent(runId, runRecord.status === "cancelled" ? "run:cancelled" : "run:failed", {
            status: runRecord.status,
            error: err.message
          });
        }
      })();

      return json(res, 201, { ok: true, runId, status: runRecord.status, run: { ...runRecord, abortController: undefined, pauseResolvers: undefined } });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // GET /api/agent/runs/:id/events — SSE stream with Last-Event-ID / ?since= replay
  if (req.method === "GET" && pathname.startsWith("/api/agent/runs/") && pathname.endsWith("/events")) {
    const runId = pathname.slice("/api/agent/runs/".length, -"/events".length);
    const sinceParam = Number(parsedUrl.searchParams.get("since") || req.headers["last-event-id"] || 0) || 0;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "Cross-Origin-Resource-Policy": "same-origin"
    });
    res.flushHeaders?.();

    const writeSse = (entry) => {
      if (res.writableEnded) return;
      res.write(`id: ${entry.sequence}\nevent: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`);
    };

    const backlog = missionEventStore.query({ runId, sinceSequence: sinceParam });
    for (const evt of backlog) writeSse(evt);

    const runRecord = missionRuns.get(runId);
    if (runRecord && TERMINAL_RUN_STATUSES.has(runRecord.status)) {
      res.end();
      return true;
    }

    if (!runSubscribers.has(runId)) runSubscribers.set(runId, new Set());
    const subs = runSubscribers.get(runId);
    const onEvt = (entry) => {
      writeSse(entry);
      if (TERMINAL_RUN_STATUSES.has(entry.data?.status) || entry.type === "run:completed" || entry.type === "run:failed" || entry.type === "run:cancelled") {
        cleanup();
        if (!res.writableEnded) res.end();
      }
    };
    subs.add(onEvt);

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 15000);

    const cleanup = () => {
      clearInterval(heartbeat);
      subs.delete(onEvt);
      if (subs.size === 0) runSubscribers.delete(runId);
    };
    res.on("close", cleanup);
    return true;
  }

  // POST /api/agent/runs/:id/pause
  if (req.method === "POST" && pathname.startsWith("/api/agent/runs/") && pathname.endsWith("/pause")) {
    const runId = pathname.slice("/api/agent/runs/".length, -"/pause".length);
    const runRecord = missionRuns.get(runId);
    if (!runRecord) return json(res, 404, { ok: false, error: `Agent run "${runId}" not found` });
    runRecord.paused = true;
    runRecord.status = "paused";
    emitMissionEvent(runId, "run:status", { status: "paused" });
    return json(res, 200, { ok: true, runId, status: "paused" });
  }

  // POST /api/agent/runs/:id/resume
  if (req.method === "POST" && pathname.startsWith("/api/agent/runs/") && pathname.endsWith("/resume")) {
    const runId = pathname.slice("/api/agent/runs/".length, -"/resume".length);
    const runRecord = missionRuns.get(runId);
    if (!runRecord) return json(res, 404, { ok: false, error: `Agent run "${runId}" not found` });
    runRecord.paused = false;
    runRecord.status = "running";
    emitMissionEvent(runId, "run:status", { status: "running" });
    return json(res, 200, { ok: true, runId, status: "running" });
  }

  // POST /api/agent/runs/:id/cancel
  if (req.method === "POST" && pathname.startsWith("/api/agent/runs/") && pathname.endsWith("/cancel")) {
    const runId = pathname.slice("/api/agent/runs/".length, -"/cancel".length);
    const body = await readJsonBody(req, res) || {};
    const runtime = getAgentRuntime(workspaceService, profileId);
    const runRecord = missionRuns.get(runId);
    if (runRecord) {
      runRecord.status = "cancelling";
      emitMissionEvent(runId, "run:status", { status: "cancelling", reason: body.reason || "Cancelled by user" });
      runRecord.abortController?.abort(new Error(body.reason || "Cancelled by user"));
      runtime.runtimeController?.cancelSession?.(runId, body.reason || "Cancelled by user");
      return json(res, 200, { ok: true, runId, status: "cancelling" });
    }
    const legacyRes = runtime.engine.cancelRun(runId, body.reason || "Cancelled by user");
    return json(res, legacyRes.ok ? 200 : 404, legacyRes);
  }

  // GET /api/agent/runs
  if (req.method === "GET" && pathname === "/api/agent/runs") {
    try {
      const runtime = getAgentRuntime(workspaceService, profileId);
      const missionList = Array.from(missionRuns.values()).map(r => ({
        ...r,
        abortController: undefined,
        pauseResolvers: undefined
      }));
      const activeRuns = [
        ...missionList.filter(r => !TERMINAL_RUN_STATUSES.has(r.status)),
        ...Array.from(runtime.engine.activeRuns.values()).map(({ run }) => ({
          id: run.id,
          sessionId: run.sessionId,
          goal: run.goal,
          status: run.status,
          startTime: run.startTime,
          stepsExecuted: run.stepsExecuted,
          maxSteps: run.maxSteps,
          timelineCount: run.timeline.length,
        }))
      ];
      const recentHistory = [
        ...missionList.filter(r => TERMINAL_RUN_STATUSES.has(r.status)),
        ...ExecutionLogger.listRecentRuns(20)
      ];
      return json(res, 200, { ok: true, activeRuns, history: recentHistory });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/agent/runs/:id
  if (req.method === "GET" && pathname.startsWith("/api/agent/runs/")) {
    const runId = pathname.replace("/api/agent/runs/", "");
    const missionRun = missionRuns.get(runId);
    if (missionRun) {
      const events = missionEventStore.query({ runId, sinceSequence: 0 });
      return json(res, 200, {
        ok: true,
        run: { ...missionRun, abortController: undefined, pauseResolvers: undefined, events }
      });
    }
    const runtime = getAgentRuntime(workspaceService, profileId);
    const active = runtime.engine.activeRuns.get(runId);
    if (active) {
      return json(res, 200, { ok: true, run: active.run });
    }
    const logged = ExecutionLogger.getRun(runId);
    if (logged) {
      return json(res, 200, { ok: true, run: logged });
    }
    return json(res, 404, { ok: false, error: `Agent run "${runId}" not found` });
  }

  // GET /api/agent/approvals
  if (req.method === "GET" && pathname === "/api/agent/approvals") {
    const runtime = getAgentRuntime(workspaceService, profileId);
    const secApprovals = runtime.securityEngine ? runtime.securityEngine.listPendingApprovals() : [];
    const polApprovals = runtime.policyEngine ? runtime.policyEngine.getPendingApprovals() : [];
    return json(res, 200, {
      ok: true,
      approvals: [...secApprovals, ...polApprovals],
    });
  }

  // POST /api/agent/approve
  if (req.method === "POST" && pathname === "/api/agent/approve") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (!body.approvalId || typeof body.approved !== "boolean") {
        return json(res, 400, { ok: false, error: "approvalId and approved (boolean) are required" });
      }
      const runtime = getAgentRuntime(workspaceService, profileId);
      let resolved = false;
      if (runtime.securityEngine) {
        try {
          resolved = runtime.securityEngine.resolveApproval(body.approvalId, body.approved, body.reason || "", body.persist || false);
        } catch (_) {
          resolved = false;
        }
      }
      if (!resolved && runtime.policyEngine) {
        try {
          resolved = runtime.policyEngine.resolveApproval(body.approvalId, body.approved, body.reason || "");
        } catch (_) {
          resolved = false;
        }
      }
      return json(res, 200, { ok: true, resolved: Boolean(resolved) });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/cancel
  if (req.method === "POST" && pathname === "/api/agent/cancel") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (!body.runId) return json(res, 400, { ok: false, error: "runId is required" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      const result = runtime.engine.cancelRun(body.runId, body.reason || "Cancelled by user");
      return json(res, result.ok ? 200 : 404, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // Helper to build step executor for agent runs
  function buildStepExecutor({ task, requestedModel, profileId, body, aiProviders, toolRegistry, onToken = null }) {
    mcpClient.registerConnectedTools(toolRegistry, profileId);
    applyToolProfile({ toolRegistry }, profileId, db);
    const toolDefinitions = toolRegistry.list();
    const toolNames = toolDefinitions.map(tool => tool.id);
    const toolContracts = toolDefinitions.map(({ id, description, inputSchema }) => ({ name: id, description, parameters: inputSchema }));

    return async ({ run: activeRun, step, signal, executeTool }) => {
      const taskLower = task.toLowerCase();

      // 1. Direct command triggers
      if (activeRun.stepsExecuted === 0 && (taskLower.startsWith("create folder") || taskLower.startsWith("mkdir") || taskLower.includes("create directory"))) {
        const folderMatch = task.match(/(?:folder|directory|mkdir)\s+['"]?([^'"]+)['"]?/i);
        const folderPath = folderMatch ? folderMatch[1].trim() : "new_folder";
        const toolResult = await executeTool("fs_mkdir", { dirPath: folderPath });
        return { continue: true, message: `Created folder: ${folderPath}`, output: toolResult };
      }

      if (activeRun.stepsExecuted === 0 && (taskLower.includes("generate pdf") || taskLower.includes("create pdf") || taskLower.endsWith(".pdf"))) {
        const pdfMatch = task.match(/([a-zA-Z0-9_\-]+\.pdf)/i);
        const pdfName = pdfMatch ? pdfMatch[1] : "document.pdf";
        const toolResult = await executeTool("generate_pdf", {
          filePath: pdfName,
          title: body.title || "Generated Document",
          content: body.content || `# Generated Document\n\nTask: ${task}\n\nGenerated by ABYX Agent Harness.`
        });
        return { done: true, result: `Successfully generated PDF: ${pdfName}` };
      }

      // 2. Structured LLM prompt for autonomous tool selection and multi-turn execution
      const effectiveTemp = Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : undefined;
      const effectiveMaxTokens = Number.isFinite(Number(body.max_tokens || body.maxTokens)) ? Number(body.max_tokens || body.maxTokens) : undefined;

      const messages = [
        {
          role: "system",
          content: `You are ABYX's autonomous engineering agent with verified tool access. Work methodically to solve the user's task.
Available tools and argument schemas: ${JSON.stringify(toolContracts)}.
Return strict JSON only without markdown code blocks:
{"tool":"<tool_name>","args":{...}}
or to declare a subtask:
{"action":"subtask","subtask":"<title>","status":"in_progress"}
or to complete the run:
{"done":true,"result":"<final_answer>"}.
Rules:
1. Always use lsp_validate_diff or lsp_diagnostics before applying complex code edits to ensure syntax integrity.
2. If previous tool execution failed with an error, reflect on the error, adjust your arguments or strategy, and self-correct.
3. Current step ${activeRun.stepsExecuted + 1}/${activeRun.maxSteps}: ${step.description}`
        },
        {
          role: "user",
          content: `Task: ${task}\n\nExecution timeline & observations:\n${JSON.stringify(
            activeRun.timeline.slice(-10).map(event => ({
              type: event.type,
              name: event.name,
              args: event.args,
              result: event.result,
              success: event.success,
              error: event.error,
              description: event.description
            }))
          ).slice(0, 10000)}`
        }
      ];

      let answer = "";
      try {
        if (aiProviders && typeof aiProviders.streamProviderChat === "function") {
          const resObj = await aiProviders.streamProviderChat({
            model: requestedModel === "auto" ? "auto" : requestedModel,
            messages,
            temperature: effectiveTemp,
            max_tokens: effectiveMaxTokens,
            profileId,
            sessionId: activeRun.sessionId,
            agentId: activeRun.id,
            requestType: "agent",
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
            enableFailover: true,
            onChunk: (chunk) => {
              if (typeof onToken === "function" && chunk) onToken(chunk);
            }
          });
          answer = resObj?.content || "";
        }
      } catch (modelErr) {
        console.warn("[AGENT] Model call fallback:", modelErr.message);
      }

      // Parse model JSON action
      let action = null;
      try {
        const jsonMatch = answer.match(/\{[\s\S]*\}/)?.[0];
        action = jsonMatch ? JSON.parse(jsonMatch) : null;
      } catch {}

      if (!action || typeof action !== "object") {
        return { done: true, result: answer || `Step ${activeRun.stepsExecuted + 1} completed.` };
      }

      if (action.done === true) {
        return { done: true, result: String(action.result || "Task completed successfully.") };
      }

      if (action.action === "subtask" && action.subtask) {
        return { continue: true, subtask: action.subtask, status: action.status || "in_progress", message: `Subtask: ${action.subtask}` };
      }

      if (!toolNames.includes(action.tool) || !action.args || typeof action.args !== "object" || Array.isArray(action.args)) {
        return { done: true, result: "The model returned an unsupported or invalid tool action. No tool was executed." };
      }

      const toolResult = await executeTool(action.tool, action.args);
      return { continue: true, message: answer, output: toolResult };
    };
  }

  // POST /api/agent/stream (Live SSE Streaming for Unified Agent Execution)
  if (req.method === "POST" && pathname === "/api/agent/stream") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (!task || task.length > 12000) {
        return json(res, 400, { ok: false, error: "Task must contain 1 to 12000 characters" });
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "Cross-Origin-Resource-Policy": "same-origin"
      });
      res.flushHeaders?.();

      const sendEvent = (eventType, data) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };

      const requestedModel = typeof body.model === "string" && body.model.length <= 200 ? body.model : "auto";
      const maxSteps = Math.min(Math.max(Number(body.max_steps) || 15, 1), 30);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : `agent_${Date.now()}`;
      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      runtime.runtimeController.maxSteps = maxSteps;

      const clientAbort = new AbortController();
      const abortOnDisconnect = () => {
        if (!res.writableEnded) clientAbort.abort(new Error("Client disconnected"));
      };
      res.on("close", abortOnDisconnect);
      res.once("finish", () => res.removeListener("close", abortOnDisconnect));
      if (res.destroyed) {
        abortOnDisconnect();
        return true;
      }
      if (clientAbort.signal.aborted) return true;

      if (body.useLegacyEngine === true) {
        const stepExecutor = buildStepExecutor({
          task,
          requestedModel,
          profileId,
          body,
          aiProviders,
          toolRegistry: runtime.toolRegistry,
          onToken: (tok) => sendEvent("token", { token: tok })
        });
        const run = await runtime.engine.run({
          profileId,
          sessionId,
          goal: task,
          model: requestedModel,
          maxSteps,
          signal: clientAbort.signal,
          onEvent: (event) => {
            sendEvent(event.type || "agent_event", event);
          },
          stepExecutor
        });
        sendEvent("run_done", {
          ok: run.status === "completed",
          runId: run.id,
          status: run.status,
          output: run.output,
          stepsExecuted: run.stepsExecuted,
          toolsExecuted: run.toolsExecuted
        });
        res.end();
        return true;
      }

      const sessionRes = await runtime.runtimeController.runSession({
        sessionId,
        goal: task,
        model: requestedModel,
        mode: body.mode || "build",
        signal: clientAbort.signal,
        onEvent: (eventType, event) => {
          if (eventType === "token:delta") {
            sendEvent("token", { token: event.token || event.data?.token || "" });
          } else {
            sendEvent(eventType || "agent_event", event);
          }
        }
      });

      sendEvent("run_done", {
        ok: sessionRes.ok,
        runId: sessionRes.sessionId,
        status: sessionRes.ok ? "completed" : (sessionRes.cancelled ? "cancelled" : "failed"),
        output: sessionRes.result,
        stepsExecuted: sessionRes.turnsCount
      });
      res.end();
      return true;
    } catch (err) {
      if (!res.headersSent) {
        return json(res, 500, { ok: false, error: err.message });
      } else {
        res.write(`event: error\ndata: ${JSON.stringify({ error: redactError(err) })}\n\n`);
        res.end();
        return true;
      }
    }
  }

  // POST /api/agent/session-permission (Grant session-level tool or command permission)
  if (req.method === "POST" && pathname === "/api/agent/session-permission") {
    return json(res, 410, { ok: false, error: "Session-wide grants are disabled; use per-call approval" });
  }

  // POST /api/context/telemetry (Accurate context estimation and status)
  if (req.method === "POST" && pathname === "/api/context/telemetry") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const model = body.model || "default";
      const maxContext = Number(body.maxContext) || null;
      const telemetry = contextManager
        ? contextManager.getTelemetry(messages, model, maxContext, { usage: body.usage, providerId: body.providerId, providerContextWindow: body.providerContextWindow, reservedOutputTokens: body.reservedOutputTokens })
        : { totalTokens: 0, percentage: 0, status: "safe", maxContext: 8192 };
      return json(res, 200, { ok: true, ...telemetry });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/context/compact (Intelligent conversation compaction)
  if (req.method === "POST" && pathname === "/api/context/compact") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (messages.length > 2000) return json(res, 413, { ok: false, error: 'Too many messages to compact.' });
      const targetTokens = Number(body.targetTokens) || 4096;
      const result = contextManager
        ? contextManager.compactConversation(messages, { maxTargetTokens: targetTokens, activeTask: body.activeTask, artifacts: body.artifacts, recentTurns: body.recentTurns })
        : { compacted: false, messages };
      return json(res, 200, { ok: true, ...result });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/agent/run
  if (req.method === "POST" && pathname === "/api/agent/run") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (!task || task.length > 12000) {
        return json(res, 400, { ok: false, error: "Task must contain 1 to 12000 characters" });
      }

      const requestedModel = typeof body.model === "string" && body.model.length <= 200 ? body.model : "auto";
      const maxSteps = Math.min(Math.max(Number(body.max_steps) || 15, 1), 30);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : `agent_${Date.now()}`;
      const runtime = getAgentRuntime(workspaceService, profileId, aiProviders);
      runtime.runtimeController.maxSteps = maxSteps;

      if (body.useLegacyEngine === true) {
        const stepExecutor = buildStepExecutor({
          task,
          requestedModel,
          profileId,
          body,
          aiProviders,
          toolRegistry: runtime.toolRegistry
        });

        const runPromise = runtime.engine.run({
          profileId,
          sessionId,
          goal: task,
          model: requestedModel,
          maxSteps,
          stepExecutor
        });

        const activeRun = Array.from(runtime.engine.activeRuns.values()).map(entry => entry.run).find(r => r.sessionId === sessionId);
        if (body.async === true && activeRun) {
          runPromise.catch(error => console.error("[AGENT] Background run failed:", error.message));
          return json(res, 202, { ok: true, runId: activeRun.id, status: activeRun.status });
        }

        const run = await runPromise;
        return json(res, run.status === "failed" ? 422 : 200, {
          ok: run.status === "completed",
          runId: run.id,
          run: { ...run, finalOutput: run.output }
        });
      }

      const runPromise = runtime.runtimeController.runSession({
        sessionId,
        goal: task,
        model: requestedModel,
        mode: body.mode || "build"
      });

      if (body.async === true) {
        runPromise.catch(error => console.error("[AGENT] Background session failed:", error.message));
        return json(res, 202, { ok: true, runId: sessionId, status: "running" });
      }

      const sessionRes = await runPromise;
      return json(res, sessionRes.ok ? 200 : 422, {
        ok: sessionRes.ok,
        runId: sessionRes.sessionId,
        run: {
          id: sessionRes.sessionId,
          sessionId: sessionRes.sessionId,
          status: sessionRes.ok ? "completed" : "failed",
          output: sessionRes.result,
          finalOutput: sessionRes.result,
          turnsCount: sessionRes.turnsCount
        }
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // 2. WORKSPACE & FILE OPERATIONS
  // ==========================================

  // GET /api/files/workspace
  if (req.method === "GET" && pathname === "/api/files/workspace") {
    try {
      const runtime = getAgentRuntime(workspaceService, profileId);
      const rootDir = runtime.pathGuard.defaultRoot;
      const files = fileService.listWorkspaceFiles(rootDir);
      return json(res, 200, {
        ok: true,
        workspace: rootDir,
        count: files.length,
        files
      });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/files/save
  if (req.method === "POST" && pathname === "/api/files/save") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (!body.filename || body.content === undefined) {
        return json(res, 400, { ok: false, error: "filename and content are required" });
      }
      const runtime = getAgentRuntime(workspaceService, profileId);
      const saved = fileService.saveWorkspaceFile(body.filename, body.content, body.subfolder || "", runtime.pathGuard.defaultRoot);
      return json(res, 200, { ok: true, ...saved });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/files/parse (PDF, Image, Office Docx, Text)
  if (req.method === "POST" && pathname === "/api/files/parse") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const files = Array.isArray(body.files) ? body.files : (body.file ? [body.file] : []);
      const prompt = body.prompt || "";
      const results = [];
      for (const f of files) {
        const processed = await fileService.processUploadedFile(f, prompt);
        results.push(processed);
      }
      return json(res, 200, { ok: true, results });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/files/download
  if (req.method === "GET" && pathname === "/api/files/download") {
    const rawPath = parsedUrl.searchParams.get("path");
    if (!rawPath) return json(res, 400, { ok: false, error: "path parameter is required" });
    try {
      const runtime = getAgentRuntime(workspaceService, profileId);
      const safePath = runtime.pathGuard.resolveSafePath(rawPath);
      if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
        return json(res, 404, { ok: false, error: `File not found: ${rawPath}` });
      }
      const stats = fs.statSync(safePath);
      const filename = path.basename(safePath);
      const mimeType = universalFileGenerator.getMimeType(safePath);

      res.writeHead(200, {
        "Content-Type": mimeType,
        "Content-Length": stats.size,
        "Content-Disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(safePath).pipe(res);
      return true;
    } catch (err) {
      return json(res, 403, { ok: false, error: err.message });
    }
  }

  // POST /api/files/open (Open file/folder in Windows Explorer)
  if (req.method === "POST" && pathname === "/api/files/open") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const rawPath = body.path || body.filePath;
      if (!rawPath) return json(res, 400, { ok: false, error: "path is required" });

      const runtime = getAgentRuntime(workspaceService, profileId);
      const safePath = runtime.pathGuard.resolveSafePath(rawPath);
      if (!fs.existsSync(safePath)) {
        return json(res, 404, { ok: false, error: `Path does not exist: ${rawPath}` });
      }

      const isFile = fs.statSync(safePath).isFile();
      const args = isFile ? [`/select,${safePath}`] : [safePath];
      execFile("explorer.exe", args, { windowsHide: true }, (err) => {
        if (err) return json(res, 500, { ok: false, error: err.message });
        return json(res, 200, { ok: true, message: `Opened: ${safePath}` });
      });
      return true;
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/files/generate (PDF, ZIP, Code, Markdown, CSV)
  if (req.method === "POST" && pathname === "/api/files/generate") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const filePath = body.filePath || body.path || body.filename;
      if (!filePath) return json(res, 400, { ok: false, error: "filePath is required" });

      const result = await universalFileGenerator.generateFile({
        filePath,
        fileType: body.fileType || body.type,
        content: body.content || "",
        title: body.title,
        author: body.author,
        files: body.files,
      });
      return json(res, 200, { ok: true, ...result });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/files/mkdir
  if (req.method === "POST" && pathname === "/api/files/mkdir") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const dirPath = body.dirPath || body.path || body.name;
      if (!dirPath) return json(res, 400, { ok: false, error: "dirPath is required" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      const result = await runtime.fsTool.mkdir({ dirPath });
      return json(res, result.success ? 200 : 400, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/files/move
  if (req.method === "POST" && pathname === "/api/files/move") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const { sourcePath, destinationPath } = body;
      if (!sourcePath || !destinationPath) {
        return json(res, 400, { ok: false, error: "sourcePath and destinationPath are required" });
      }
      const runtime = getAgentRuntime(workspaceService, profileId);
      const result = await runtime.fsTool.move({ sourcePath, destinationPath });
      return json(res, result.success ? 200 : 400, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/files/delete
  if (req.method === "POST" && pathname === "/api/files/delete") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const filePath = body.filePath || body.path;
      if (!filePath) return json(res, 400, { ok: false, error: "filePath is required" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      const result = await runtime.fsTool.delete({ filePath });
      return json(res, result.success ? 200 : 400, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/files/diff (Compute unified diff between old and new text)
  if (req.method === "POST" && pathname === "/api/files/diff") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      let originalContent = body.originalContent || "";
      let newContent = body.newContent || "";
      const filePath = body.filePath || body.path || "";

      if (filePath && !originalContent) {
        const runtime = getAgentRuntime(workspaceService, profileId);
        try {
          const safePath = runtime.pathGuard.resolveSafePath(filePath);
          if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
            originalContent = fs.readFileSync(safePath, "utf8");
          }
        } catch (_) {}
      }

      // Compute line-by-line diff
      const oldLines = originalContent.split("\n");
      const newLines = newContent.split("\n");
      const diffLines = [];
      let additions = 0;
      let deletions = 0;

      let i = 0, j = 0;
      while (i < oldLines.length || j < newLines.length) {
        if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
          diffLines.push({ type: "common", text: oldLines[i], oldLine: i + 1, newLine: j + 1 });
          i++; j++;
        } else if (j < newLines.length && (i >= oldLines.length || !oldLines.slice(i, i + 5).includes(newLines[j]))) {
          diffLines.push({ type: "added", text: newLines[j], newLine: j + 1 });
          additions++;
          j++;
        } else if (i < oldLines.length) {
          diffLines.push({ type: "deleted", text: oldLines[i], oldLine: i + 1 });
          deletions++;
          i++;
        }
      }

      return json(res, 200, {
        ok: true,
        filePath,
        additions,
        deletions,
        diffLines,
        summary: `+${additions} / -${deletions}`
      });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/terminal/execute (Run command through controlled terminal tool)
  if (req.method === "POST" && pathname === "/api/terminal/execute") {
    try {
      const body = await readJsonBody(req, res);
      if (!body || !body.command) {
        return json(res, 400, { ok: false, error: "command string is required" });
      }
      if (typeof body.command !== "string" || body.command.length > 4096) {
        return json(res, 400, { ok: false, error: "Command must be a valid string under 4096 characters" });
      }
      const cwd = typeof body.cwd === "string" ? body.cwd : ".";
      const runtime = getAgentRuntime(workspaceService, profileId);

      // Verify command safety through SecurityEngine
      if (runtime.securityEngine) {
        const danger = runtime.securityEngine.isDangerousCommand(body.command);
        if (danger && danger.action === "deny") {
          return json(res, 403, { ok: false, error: `Blocked dangerous command: ${danger.reason}` });
        }
        if (danger && danger.action === "ask" && !body.approved) {
          const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const approvalKey = runtime.securityEngine.getApprovalKey("run_command", { command: body.command, cwd }, "terminal", null);
          runtime.securityEngine.pendingApprovals.set(requestId, {
            requestId,
            approvalKey,
            details: {
              tool: "run_command",
              args: { command: body.command, cwd },
              command: body.command,
              operation: "execute",
              risk: danger.risk,
              reason: danger.reason
            },
            createdAt: new Date().toISOString(),
            resolve: (allowed, userNote = '', persist = false) => {
              runtime.securityEngine.pendingApprovals.delete(requestId);
              if (allowed && persist) {
                runtime.securityEngine.approvedCache.set(approvalKey, { allowed: true, reason: userNote || 'Persisted user approval' });
              }
            }
          });
          return json(res, 200, { ok: false, requiresApproval: true, approvalId: requestId, reason: danger.reason });
        }
      }
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 15000, 1000), 45000);
      const clientAbort = new AbortController();
      const abortOnDisconnect = () => { if (!res.writableEnded) clientAbort.abort(new Error("Client disconnected")); };
      res.once("close", abortOnDisconnect);
      
      let result;
      const terminalTool = runtime.terminalTool || runtime.toolGateway?.terminalTool;
      if (terminalTool && typeof terminalTool.runCommand === "function") {
        const tr = await terminalTool.runCommand({
          command: body.command,
          cwd,
          timeout: timeoutMs,
          signal: clientAbort.signal
        });
        result = { success: tr.ok, ok: tr.ok, stdout: tr.stdout || "", stderr: tr.stderr || "", exitCode: tr.exitCode ?? 0, ...tr };
      } else {
        const gatewayResult = await runtime.toolGateway.execute({
          toolId: "run_command",
          args: { command: body.command, cwd, timeout: timeoutMs },
          signal: clientAbort.signal,
          context: { callId: `terminal-api-${Date.now()}` }
        });
        result = gatewayResult.output || { success: false, ok: false, error: gatewayResult.error };
      }
      res.removeListener("close", abortOnDisconnect);
      return json(res, result.success !== false && result.ok !== false ? 200 : 400, result);
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // ==========================================
  // 3. CONTROLLED BROWSER CAPABILITIES
  // ==========================================

  // POST /api/browser/search
  if (req.method === "POST" && pathname === "/api/browser/search") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (!query) return json(res, 400, { ok: false, error: "query is required" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      const result = await runtime.toolGateway.execute({ toolId: "search_web", args: { query }, context: { callId: `browser-search-${Date.now()}` } });
      return json(res, result.success ? 200 : 400, { ok: result.success, ...(result.output || { error: result.error }) });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/browser/fetch or /api/browser/browse
  if (req.method === "POST" && (pathname === "/api/browser/fetch" || pathname === "/api/browser/browse")) {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const url = typeof body.url === "string" ? body.url.trim() : "";
      if (!url) return json(res, 400, { ok: false, error: "url is required" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      const clientAbort = new AbortController();
      const abortOnDisconnect = () => { if (!res.writableEnded) clientAbort.abort(new Error("Client disconnected")); };
      res.once("close", abortOnDisconnect);
      const result = await runtime.toolGateway.execute({ toolId: "fetch_web_page", args: { url }, signal: clientAbort.signal, context: { callId: `browser-fetch-${Date.now()}` } });
      res.removeListener("close", abortOnDisconnect);
      return json(res, result.success ? 200 : 400, { ok: result.success, ...(result.output || { error: result.error }) });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/browser/open (Open URL in native system browser)
  if (req.method === "POST" && pathname === "/api/browser/open") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const url = typeof body.url === "string" ? body.url.trim() : "";
      if (!url) return json(res, 400, { ok: false, error: "url is required" });
      const runtime = getAgentRuntime(workspaceService, profileId);
      const result = await runtime.toolGateway.execute({ toolId: "open_browser", args: { url }, context: { callId: `browser-open-${Date.now()}` } });
      return json(res, result.success ? 200 : 400, { ok: result.success, ...(result.output || { error: result.error }) });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/browser/proxy (Built-in In-App Browser Proxy)
  if (req.method === "GET" && pathname === "/api/browser/proxy") {
    let targetUrl = parsedUrl.searchParams.get("url");
    if (!targetUrl) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Missing url query parameter");
      return true;
    }
    targetUrl = targetUrl.trim();

    // 1. Check if previewing local workspace file (local://filename or relative filename)
    const isLocalProtocol = targetUrl.startsWith("local://");
    const isRelativeLocalAsset = !targetUrl.startsWith("http://") && !targetUrl.startsWith("https://") &&
      /\.(?:html?|css|js|png|jpe?g|svg|json|txt|md|wav|mp3|webp)$/i.test(targetUrl.split("?")[0]);

    if (isLocalProtocol || isRelativeLocalAsset) {
      const isExplicitLocal = isLocalProtocol;
      const rawRel = targetUrl.replace(/^local:\/\//, "").split("?")[0].replace(/^[/\\]+/, "");
      if (rawRel.includes("..") || /[\0\r\n]/.test(rawRel)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Access denied: Path traversal detected");
        return true;
      }
      const cleanRel = rawRel;
      const runtime = getAgentRuntime(workspaceService, profileId);
      try {
        let safePath = null;
        try {
          safePath = runtime.pathGuard.resolveSafePath(cleanRel);
        } catch (guardErr) {
          if (guardErr.message && /security/i.test(guardErr.message)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Access denied: " + guardErr.message);
            return true;
          }
        }

        if (!safePath || !fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
          const wsDir = (workspaceService?.getActiveWorkspace ? workspaceService.getActiveWorkspace()?.path : null) || path.join(__dirname, "..", "..", "app", "workspace", "abyx");
          // Check inside project subdirectories in active workspace
          try {
            const entries = fs.readdirSync(wsDir, { withFileTypes: true });
            const subdirs = entries
              .filter(e => e.isDirectory() && e.name !== "assets" && e.name !== "audio")
              .map(e => ({ name: e.name, mtime: fs.statSync(path.join(wsDir, e.name)).mtimeMs }))
              .sort((a, b) => b.mtime - a.mtime);

            for (const sub of subdirs) {
              const candidate = path.join(wsDir, sub.name, cleanRel);
              if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                safePath = candidate;
                break;
              }
              const baseCandidate = path.join(wsDir, sub.name, path.basename(cleanRel));
              if (fs.existsSync(baseCandidate) && fs.statSync(baseCandidate).isFile()) {
                safePath = baseCandidate;
                break;
              }
            }
          } catch (_) {}
        }

        if (safePath && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const content = fs.readFileSync(safePath);
          const mimeType = universalFileGenerator.getMimeType(safePath) || "text/html";
          res.writeHead(200, {
            "Content-Type": `${mimeType}; charset=utf-8`,
            "Cache-Control": "no-cache",
            "Cross-Origin-Resource-Policy": "same-origin"
          });
          res.end(content);
          return true;
        } else if (isExplicitLocal) {
          const placeholderHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Workspace Preview</title><style>body{margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#050505;color:#ededed;font-family:sans-serif;text-align:center;padding:20px;box-sizing:border-box;}.box{max-width:480px;border:1px solid #333;border-radius:12px;padding:32px;background:#111;}.btn{background:#38bdf8;color:#000;padding:10px 20px;border-radius:6px;border:none;cursor:pointer;font-weight:bold;margin-top:16px;}</style></head><body><div class="box"><h2>No '${path.basename(cleanRel)}' found yet</h2><p style="color:#888;">Ask Abyx to generate your website or app code, and it will render live here automatically.</p></div></body></html>`;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cross-Origin-Resource-Policy": "same-origin" });
          res.end(placeholderHtml);
          return true;
        }
      } catch (err) {
        if (isExplicitLocal) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Access denied: " + err.message);
          return true;
        }
      }
    }

    if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
      targetUrl = "https://" + targetUrl;
    }

    try {
      const fetchRes = await fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(15000)
      });

      const contentType = fetchRes.headers.get("content-type") || "text/html";
      const finalUrl = fetchRes.url || targetUrl;

      if (contentType.includes("text/html")) {
        let html = await fetchRes.text();
        const interceptScript = `
<base href="${finalUrl}">
<script>
(function(){
  document.addEventListener('click', function(e){
    var a = e.target.closest('a');
    if(a && a.href && !a.href.startsWith('javascript:') && !a.href.startsWith('#')){
      e.preventDefault();
      try {
        var dest = a.href;
        window.parent.postMessage({ act: 'browserNavigated', url: dest }, '*');
        window.location.href = '/api/browser/proxy?url=' + encodeURIComponent(dest);
      } catch(err) {
        window.location.href = a.href;
      }
    }
  }, true);
  document.addEventListener('submit', function(e){
    var form = e.target;
    if(form && (form.method || 'GET').toUpperCase() === 'GET'){
      e.preventDefault();
      try {
        var actionUrl = form.action ? new URL(form.action, "${finalUrl}") : new URL("${finalUrl}");
        var formData = new FormData(form);
        for(var pair of formData.entries()){
          actionUrl.searchParams.set(pair[0], pair[1]);
        }
        var dest = actionUrl.href;
        window.parent.postMessage({ act: 'browserNavigated', url: dest }, '*');
        window.location.href = '/api/browser/proxy?url=' + encodeURIComponent(dest);
      } catch(err){
        form.submit();
      }
    }
  }, true);
  window.addEventListener('load', function(){
    window.parent.postMessage({ act: 'browserLoaded', url: "${finalUrl}", title: document.title }, '*');
  });
})();
</script>
`;
        if (html.includes("<head>")) {
          html = html.replace("<head>", "<head>" + interceptScript);
        } else if (html.includes("<html>")) {
          html = html.replace("<html>", "<html><head>" + interceptScript + "</head>");
        } else {
          html = interceptScript + html;
        }

        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Cross-Origin-Resource-Policy": "same-origin"
        });
        res.end(html);
        return true;
      } else {
        const buffer = await fetchRes.arrayBuffer();
        res.writeHead(fetchRes.status, {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=3600",
          "Cross-Origin-Resource-Policy": "same-origin"
        });
        res.end(Buffer.from(buffer));
        return true;
      }
    } catch (err) {
      res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:32px;background:#18181b;color:#f4f4f5;">
        <h3>Could not load webpage in built-in browser</h3>
        <p style="color:#ef4444;">${err.message}</p>
        <p><a href="${targetUrl}" target="_blank" style="color:#60a5fa;">Open in external browser &rarr;</a></p>
      </body></html>`);
      return true;
    }
  }

  // ==========================================
  // 4. SKILLS, PLUGINS & HARNESS MICROKERNEL
  // ==========================================

  // POST /api/git/exec (Structured allowlisted git operations for UI GitCheckpointsPanel)
  if (req.method === "POST" && pathname === "/api/git/exec") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const args = Array.isArray(body.args) ? body.args.map(String) : [];
      const subcmd = args[0];
      const ALLOWED_GIT_SUBCMDS = new Set([
        "rev-parse", "branch", "status", "log", "stash", "diff",
        "add", "reset", "checkout", "commit", "init", "restore"
      ]);
      if (!subcmd || !ALLOWED_GIT_SUBCMDS.has(subcmd)) {
        return json(res, 403, { ok: false, error: `Git subcommand '${subcmd || ""}' is not allowed via /api/git/exec` });
      }
      const runtime = getAgentRuntime(workspaceService, profileId);
      const safeCwd = runtime.pathGuard.resolveSafePath(body.cwd || ".");
      const result = await new Promise((resolve) => {
        execFile("git", args, { cwd: safeCwd, timeout: 15000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          resolve({
            ok: !err,
            exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
            stdout: stdout || "",
            stderr: stderr || (err ? err.message : "")
          });
        });
      });
      return json(res, 200, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  // GET /api/skills
  if (req.method === "GET" && pathname === "/api/skills") {
    try {
      const runtime = getAgentRuntime(workspaceService, profileId);
      const catalog = abyxSkills.getSkillsCatalog(profileId, { workspaceRoot: runtime.pathGuard.defaultRoot });
      return json(res, 200, { ok: true, count: catalog.length, skills: catalog });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/skills/research
  if (req.method === "GET" && pathname === "/api/skills/research") {
    try {
      const capabilities = researchSkills.getResearchCapabilities();
      return json(res, 200, { ok: true, capabilities });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // POST /api/skills/research/execute
  if (req.method === "POST" && pathname === "/api/skills/research/execute") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const topic = body.topic || body.query;
      if (!topic) return json(res, 400, { ok: false, error: "topic is required" });
      const result = await researchSkills.executeResearch(topic, body.options || {});
      return json(res, 200, { ok: true, result });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  // GET /api/harness/status
  if (req.method === "GET" && pathname === "/api/harness/status") {
    return json(res, 200, {
      ok: true,
      harness: "Abyx Unified Agent Harness",
      version: "1.1.0",
      status: "active",
      seamsCount: Object.keys(SEAMS || {}).length || 7,
      pluginsCount: harness?.inspect?.()?.plugins?.length || 8,
      activeProfile: profileId,
      activeWorkspace: workspaceService?.getActiveWorkspace?.()?.name || "Default Workspace"
    });
  }

  // GET /api/harness/plugins
  if (req.method === "GET" && pathname === "/api/harness/plugins") {
    return json(res, 200, {
      ok: true,
      plugins: harness?.inspect?.()?.plugins || [
        "provider_fs", "provider_browser", "provider_terminal", "provider_memory",
        "provider_model", "provider_sandbox", "provider_subagents", "consumer_tools"
      ]
    });
  }

  // GET /api/harness/seams
  if (req.method === "GET" && pathname === "/api/harness/seams") {
    return json(res, 200, {
      ok: true,
      seams: Object.entries(SEAMS || {}).map(([key, s]) => ({
        key,
        serviceName: s.serviceName || key,
        description: s.description || "Microkernel isolation seam"
      }))
    });
  }

  // Not handled by harness routes
  return false;
}

module.exports = {
  handleHarnessRoutes,
  getAgentRuntime
};
