use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::providers::strata::StrataClient;
use crate::security::policy::PolicyMode;
use crate::store::sqlite_store::SqliteStore;
use crate::tools::gateway::ToolGateway;
use crate::types::{RunRecord, RunStatus, RuntimeEvent, UsageStats};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitRunRequest {
    pub goal: String,
    pub workspace_id: Option<String>,
    pub mode: Option<String>,
    pub autonomy: Option<String>,
    pub model_strategy: Option<String>,
    pub model: Option<String>,
    pub max_steps: Option<usize>,
    pub timeout_ms: Option<u64>,
    pub budget_usd: Option<f64>,
    pub plan_first: Option<bool>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub attached_files: Vec<String>,
    pub idempotency_key: Option<String>,
}

struct ActiveRunHandle {
    record: RunRecord,
    cancel: CancellationToken,
    paused: bool,
}

pub struct RuntimeController {
    pub store: SqliteStore,
    pub gateway: Arc<ToolGateway>,
    pub strata: StrataClient,
    runs: Arc<RwLock<HashMap<String, ActiveRunHandle>>>,
    idempotency: Arc<RwLock<HashMap<String, String>>>,
    subscribers: Arc<RwLock<HashMap<String, broadcast::Sender<RuntimeEvent>>>>,
}

impl RuntimeController {
    pub fn new(store: SqliteStore, gateway: Arc<ToolGateway>, strata: StrataClient) -> Self {
        Self {
            store,
            gateway,
            strata,
            runs: Arc::new(RwLock::new(HashMap::new())),
            idempotency: Arc::new(RwLock::new(HashMap::new())),
            subscribers: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn emit(&self, run_id: &str, event_type: &str, data: Value) {
        if let Ok(evt) = self.store.append_event(run_id, event_type, data) {
            let guard = self.subscribers.read().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = guard.get(run_id) {
                let _ = tx.send(evt);
            }
        }
    }

    pub fn subscribe(&self, run_id: &str) -> broadcast::Receiver<RuntimeEvent> {
        let mut guard = self.subscribers.write().unwrap_or_else(|e| e.into_inner());
        let tx = guard
            .entry(run_id.to_string())
            .or_insert_with(|| broadcast::channel(256).0);
        tx.subscribe()
    }

    pub fn submit_run(self: &Arc<Self>, req: SubmitRunRequest) -> Result<(RunRecord, bool), String> {
        let goal = req.goal.trim().to_string();
        if goal.is_empty() || goal.len() > 20_000 {
            return Err("Goal must contain 1 to 20000 characters".to_string());
        }

        if let Some(ref key) = req.idempotency_key {
            let existing_id = {
                let guard = self.idempotency.read().unwrap_or_else(|e| e.into_inner());
                guard.get(key).cloned()
            };
            if let Some(id) = existing_id {
                if let Some(rec) = self.get_run(&id) {
                    return Ok((rec, true));
                }
            }
        }

        let run_id = format!("run_{}", Uuid::new_v4().simple());
        let mode = req.mode.unwrap_or_else(|| "build".to_string());
        let plan_first = req.plan_first.unwrap_or(false) || mode == "plan";
        let autonomy = req.autonomy.unwrap_or_else(|| {
            if plan_first || mode == "chat" {
                "read_only".to_string()
            } else {
                "approval_required".to_string()
            }
        });
        let requested_model = req.model.unwrap_or_else(|| "auto".to_string());
        let max_steps = req.max_steps.unwrap_or(15).clamp(1, 40);
        let timeout_ms = req.timeout_ms.unwrap_or(300_000).clamp(5_000, 1_800_000);

        let record = RunRecord {
            id: run_id.clone(),
            session_id: run_id.clone(),
            workspace_id: req.workspace_id.unwrap_or_else(|| "default".to_string()),
            workspace_path: self.gateway.path_guard.primary_root().to_string_lossy().into_owned(),
            goal: goal.clone(),
            mode,
            autonomy: autonomy.clone(),
            model_strategy: req.model_strategy.unwrap_or_else(|| "auto".to_string()),
            requested_model,
            actual_provider: None,
            actual_model: None,
            fallback_reason: None,
            max_steps,
            timeout_ms,
            budget_usd: req.budget_usd,
            plan_first,
            acceptance_criteria: req.acceptance_criteria,
            attached_files: req.attached_files,
            status: RunStatus::Created,
            files_changed: Vec::new(),
            usage: UsageStats::default(),
            error: None,
            result: None,
            created_at: Utc::now().to_rfc3339(),
            started_at: None,
            completed_at: None,
        };

        let cancel = CancellationToken::new();
        {
            let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                run_id.clone(),
                ActiveRunHandle {
                    record: record.clone(),
                    cancel: cancel.clone(),
                    paused: false,
                },
            );
        }
        if let Some(key) = req.idempotency_key {
            let mut guard = self.idempotency.write().unwrap_or_else(|e| e.into_inner());
            guard.insert(key, run_id.clone());
        }
        if let Ok(json_str) = serde_json::to_string(&record) {
            let _ = self.store.upsert_run_json(&run_id, "created", &goal, &json_str);
        }
        self.emit(&run_id, "run:created", json!({ "status": "created", "goal": goal }));

        let this = Arc::clone(self);
        tokio::spawn(async move {
            this.execute_loop(run_id, cancel).await;
        });

        Ok((record, false))
    }

    fn set_status(&self, run_id: &str, status: RunStatus) {
        let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.get_mut(run_id) {
            handle.record.status = status;
            if status == RunStatus::Running || status == RunStatus::Planning {
                if handle.record.started_at.is_none() {
                    handle.record.started_at = Some(Utc::now().to_rfc3339());
                }
            }
            if status.is_terminal() {
                handle.record.completed_at = Some(Utc::now().to_rfc3339());
            }
            if let Ok(j) = serde_json::to_string(&handle.record) {
                let _ = self.store.upsert_run_json(
                    run_id,
                    serde_json::to_string(&status).unwrap_or_default().trim_matches('"'),
                    &handle.record.goal,
                    &j,
                );
            }
        }
    }

    async fn execute_loop(self: Arc<Self>, run_id: String, cancel: CancellationToken) {
        let rec = match self.get_run(&run_id) {
            Some(r) => r,
            None => return,
        };

        let policy_mode = PolicyMode::from_str_lossy(&rec.autonomy);
        let initial_status = if rec.plan_first {
            RunStatus::Planning
        } else {
            RunStatus::Running
        };
        self.set_status(&run_id, initial_status);
        self.emit(&run_id, "run:status", json!({ "status": initial_status }));

        let active_model = match self.strata.health_check().await {
            Ok(Some(id)) => id,
            _ => {
                self.finish_failed(&run_id, "Strata MoE backend is offline on port 8080".to_string());
                return;
            }
        };

        {
            let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = guard.get_mut(&run_id) {
                h.record.actual_provider = Some("strata".to_string());
                h.record.actual_model = Some(active_model.clone());
            }
        }

        let mut messages = vec![
            json!({
                "role": "system",
                "content": format!("You are ABYX Rust Harness. Mode: {}. Autonomy: {}. Workspace: {}. Use tools for verified file/git/command inspection.", rec.mode, rec.autonomy, rec.workspace_path)
            }),
            json!({ "role": "user", "content": rec.goal }),
        ];

        let tools = self.gateway.openai_tool_schemas();

        for step in 1..=rec.max_steps {
            if cancel.is_cancelled() {
                self.finish_cancelled(&run_id);
                return;
            }

            // Pause gate
            loop {
                let is_paused = {
                    let guard = self.runs.read().unwrap_or_else(|e| e.into_inner());
                    guard.get(&run_id).map(|h| h.paused).unwrap_or(false)
                };
                if !is_paused {
                    break;
                }
                if cancel.is_cancelled() {
                    self.finish_cancelled(&run_id);
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }

            self.set_status(&run_id, RunStatus::WaitingModel);
            self.emit(&run_id, "turn:start", json!({ "step": step, "status": "waiting_model" }));

            let resp = tokio::select! {
                _ = cancel.cancelled() => {
                    self.finish_cancelled(&run_id);
                    return;
                }
                res = self.strata.chat(&active_model, messages.clone(), Some(tools.clone()), 4096, 0.6) => res,
            };

            let resp_json = match resp {
                Ok(v) => v,
                Err(e) => {
                    self.finish_failed(&run_id, e);
                    return;
                }
            };

            let choice = &resp_json["choices"][0]["message"];
            let content = choice["content"].as_str().unwrap_or("").to_string();
            let tool_calls = choice["tool_calls"].as_array().cloned().unwrap_or_default();

            if tool_calls.is_empty() {
                let final_status = if !rec.acceptance_criteria.is_empty() {
                    RunStatus::RequiresVerification
                } else {
                    RunStatus::Completed
                };
                {
                    let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
                    if let Some(h) = guard.get_mut(&run_id) {
                        h.record.result = Some(content.clone());
                    }
                }
                self.set_status(&run_id, final_status);
                self.emit(&run_id, "run:completed", json!({ "status": final_status, "result": content }));
                return;
            }

            messages.push(choice.clone());
            for tc in tool_calls {
                let call_id = tc["id"].as_str().unwrap_or("call_0").to_string();
                let fn_name = tc["function"]["name"].as_str().unwrap_or("").to_string();
                let raw_args = tc["function"]["arguments"].as_str().unwrap_or("{}");
                let args: Value = serde_json::from_str(raw_args).unwrap_or_else(|_| json!({}));

                self.set_status(&run_id, RunStatus::ExecutingTool);
                self.emit(
                    &run_id,
                    "tool:call:executing",
                    json!({ "status": "executing_tool", "tool": fn_name, "args": args, "callId": call_id }),
                );

                let tool_res = self
                    .gateway
                    .execute(&run_id, &fn_name, args, policy_mode, cancel.clone())
                    .await;
                let obs = match tool_res {
                    Ok(v) => {
                        self.emit(&run_id, "tool:call:result", json!({ "tool": fn_name, "callId": call_id, "result": v }));
                        v.to_string()
                    }
                    Err(err) => {
                        self.emit(&run_id, "tool:call:error", json!({ "tool": fn_name, "callId": call_id, "error": err }));
                        json!({ "ok": false, "error": err }).to_string()
                    }
                };
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": obs
                }));
            }
        }

        self.finish_failed(&run_id, format!("Reached maxSteps ({})", rec.max_steps));
    }

    fn finish_failed(&self, run_id: &str, err: String) {
        {
            let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = guard.get_mut(run_id) {
                h.record.error = Some(err.clone());
            }
        }
        self.set_status(run_id, RunStatus::Failed);
        self.emit(run_id, "run:failed", json!({ "status": "failed", "error": err }));
    }

    fn finish_cancelled(&self, run_id: &str) {
        self.set_status(run_id, RunStatus::Cancelled);
        self.emit(run_id, "run:cancelled", json!({ "status": "cancelled" }));
    }

    pub fn get_run(&self, run_id: &str) -> Option<RunRecord> {
        let guard = self.runs.read().unwrap_or_else(|e| e.into_inner());
        guard.get(run_id).map(|h| h.record.clone())
    }

    pub fn list_runs(&self) -> (Vec<RunRecord>, Vec<RunRecord>) {
        let guard = self.runs.read().unwrap_or_else(|e| e.into_inner());
        let mut active = Vec::new();
        let mut history = Vec::new();
        for h in guard.values() {
            if h.record.status.is_terminal() {
                history.push(h.record.clone());
            } else {
                active.push(h.record.clone());
            }
        }
        (active, history)
    }

    pub fn pause_run(&self, run_id: &str) -> bool {
        let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
        if let Some(h) = guard.get_mut(run_id) {
            h.paused = true;
            h.record.status = RunStatus::Paused;
            self.emit(run_id, "run:status", json!({ "status": "paused" }));
            true
        } else {
            false
        }
    }

    pub fn resume_run(&self, run_id: &str) -> bool {
        let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
        if let Some(h) = guard.get_mut(run_id) {
            h.paused = false;
            h.record.status = RunStatus::Running;
            self.emit(run_id, "run:status", json!({ "status": "running" }));
            true
        } else {
            false
        }
    }

    pub fn cancel_run(&self, run_id: &str) -> bool {
        let mut guard = self.runs.write().unwrap_or_else(|e| e.into_inner());
        if let Some(h) = guard.get_mut(run_id) {
            h.record.status = RunStatus::Cancelling;
            h.cancel.cancel();
            self.emit(run_id, "run:status", json!({ "status": "cancelling" }));
            true
        } else {
            false
        }
    }
}
