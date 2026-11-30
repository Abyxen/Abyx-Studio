use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tower_http::services::{ServeDir, ServeFile};

use crate::providers::moe::{detect_if_moe, normalize_strata_model_id};
use crate::providers::registry::{default_provider_cards, test_provider_connection};
use crate::providers::strata::StrataClient;
use crate::runtime::controller::{RuntimeController, SubmitRunRequest};
use crate::security::policy::PolicyEngine;
use crate::tools::gateway::ToolGateway;

#[derive(Clone)]
pub struct AppState {
    pub workspace_root: PathBuf,
    pub models_dir: PathBuf,
    pub controller: Arc<RuntimeController>,
    pub gateway: Arc<ToolGateway>,
    pub policy: Arc<PolicyEngine>,
    pub strata: StrataClient,
    pub active_model: Arc<std::sync::RwLock<Option<String>>>,
}

pub fn build_router(state: AppState, dist_dir: PathBuf) -> Router {
    let index_file = dist_dir.join("index.html");
    let spa = ServeDir::new(&dist_dir).not_found_service(ServeFile::new(index_file));

    Router::new()
        .route("/api/health", get(health))
        .route("/api/agent/runs", get(list_runs).post(submit_run))
        .route("/api/agent/runs/{id}", get(get_run))
        .route("/api/agent/runs/{id}/events", get(stream_run_events))
        .route("/api/agent/runs/{id}/pause", post(pause_run))
        .route("/api/agent/runs/{id}/resume", post(resume_run))
        .route("/api/agent/runs/{id}/cancel", post(cancel_run))
        .route("/api/agent/approvals", get(list_approvals))
        .route("/api/agent/approve", post(resolve_approval))
        .route("/api/agent/tools", get(list_tools))
        .route("/api/agent/tools/toggle", post(toggle_tool))
        .route("/api/providers/capabilities", get(provider_capabilities))
        .route("/api/providers/{id}/test", post(test_provider))
        .route("/api/llm/models", get(list_llm_models))
        .route("/api/llm/start", post(start_llm))
        .route("/api/llm/chat", post(llm_chat))
        .route("/api/workspaces", get(list_workspaces))
        .route("/api/files/workspace", get(list_workspace_files))
        .route("/api/files/open", post(open_workspace_file))
        .route("/api/files/save", post(save_workspace_file))
        .route("/api/git/exec", post(git_exec))
        .fallback_service(spa)
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({
        "ok": true,
        "engine": "abyx-rust-harness",
        "version": env!("CARGO_PKG_VERSION")
    }))
}

async fn submit_run(
    State(state): State<AppState>,
    Json(req): Json<SubmitRunRequest>,
) -> (StatusCode, Json<Value>) {
    match state.controller.submit_run(req) {
        Ok((run, deduplicated)) => {
            let code = if deduplicated { StatusCode::OK } else { StatusCode::CREATED };
            (
                code,
                Json(json!({
                    "ok": true,
                    "deduplicated": deduplicated,
                    "runId": run.id,
                    "status": run.status,
                    "run": run
                })),
            )
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": e }))),
    }
}

async fn list_runs(State(state): State<AppState>) -> Json<Value> {
    let (active, history) = state.controller.list_runs();
    Json(json!({ "ok": true, "activeRuns": active, "history": history }))
}

async fn get_run(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> (StatusCode, Json<Value>) {
    match state.controller.get_run(&id) {
        Some(run) => {
            let events = state.controller.store.query_events_since(&id, 0).unwrap_or_default();
            (StatusCode::OK, Json(json!({ "ok": true, "run": run, "events": events })))
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": format!("Run '{id}' not found") }))),
    }
}

#[derive(Deserialize)]
struct EventsQuery {
    since: Option<i64>,
}

async fn stream_run_events(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<EventsQuery>,
    headers: HeaderMap,
) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let header_since = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let since = q.since.unwrap_or(header_since);

    let backlog = state
        .controller
        .store
        .query_events_since(&id, since)
        .unwrap_or_default();
    let rx = state.controller.subscribe(&id);

    let backlog_stream = stream::iter(backlog.into_iter().map(|evt| {
        let data = serde_json::to_string(&evt).unwrap_or_default();
        Ok::<Event, Infallible>(
            Event::default()
                .id(evt.sequence.to_string())
                .event(evt.event_type)
                .data(data),
        )
    }));

    let live_stream = tokio_stream::wrappers::BroadcastStream::new(rx).filter_map(|res| async move {
        match res {
            Ok(evt) => {
                let data = serde_json::to_string(&evt).unwrap_or_default();
                Some(Ok::<Event, Infallible>(
                    Event::default()
                        .id(evt.sequence.to_string())
                        .event(evt.event_type)
                        .data(data),
                ))
            }
            Err(_) => None,
        }
    });

    Sse::new(backlog_stream.chain(live_stream)).keep_alive(KeepAlive::default())
}

async fn pause_run(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> (StatusCode, Json<Value>) {
    if state.controller.pause_run(&id) {
        (StatusCode::OK, Json(json!({ "ok": true, "runId": id, "status": "paused" })))
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Run not found" })))
    }
}

async fn resume_run(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> (StatusCode, Json<Value>) {
    if state.controller.resume_run(&id) {
        (StatusCode::OK, Json(json!({ "ok": true, "runId": id, "status": "running" })))
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Run not found" })))
    }
}

async fn cancel_run(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> (StatusCode, Json<Value>) {
    if state.controller.cancel_run(&id) {
        (StatusCode::OK, Json(json!({ "ok": true, "runId": id, "status": "cancelling" })))
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Run not found" })))
    }
}

async fn list_approvals(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "ok": true, "approvals": state.policy.list_pending() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApproveReq {
    approval_id: String,
    approved: bool,
}

async fn resolve_approval(State(state): State<AppState>, Json(body): Json<ApproveReq>) -> Json<Value> {
    let resolved = state.policy.resolve(&body.approval_id, body.approved);
    Json(json!({ "ok": true, "resolved": resolved }))
}

async fn list_tools(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "ok": true, "tools": state.gateway.list_tools() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToggleToolReq {
    tool_id: String,
    enabled: bool,
}

async fn toggle_tool(State(state): State<AppState>, Json(body): Json<ToggleToolReq>) -> Json<Value> {
    let ok = state.gateway.set_enabled(&body.tool_id, body.enabled);
    Json(json!({ "ok": ok }))
}

async fn provider_capabilities() -> Json<Value> {
    Json(json!({ "ok": true, "providers": default_provider_cards() }))
}

async fn test_provider(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<Value> {
    Json(test_provider_connection(&id, &state.strata).await)
}

async fn list_llm_models(State(state): State<AppState>) -> Json<Value> {
    let mut models = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&state.models_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()).map(|e| e.eq_ignore_ascii_case("gguf")).unwrap_or(false) {
                let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
                let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                let moe = detect_if_moe(&name, Some(&p));
                models.push(json!({
                    "filename": name,
                    "name": name,
                    "sizeBytes": bytes,
                    "isMoe": moe.is_moe,
                    "engine": moe.engine,
                }));
            }
        }
    }
    Json(json!({ "ok": true, "models": models }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartLlmReq {
    model: String,
    context_size: Option<usize>,
}

async fn start_llm(State(state): State<AppState>, Json(body): Json<StartLlmReq>) -> (StatusCode, Json<Value>) {
    let safe_name = std::path::Path::new(&body.model)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let model_path = state.models_dir.join(&safe_name);
    if !model_path.exists() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Model file not found" })));
    }
    let ctx = body.context_size.unwrap_or(65536).max(65536);
    match state.strata.ensure_running(&model_path, ctx).await {
        Ok(served_id) => {
            if let Ok(mut g) = state.active_model.write() {
                *g = Some(served_id.clone());
            }
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "ready": true,
                    "port": state.strata.port,
                    "model": served_id,
                    "settings": {
                        "model": safe_name,
                        "contextSize": ctx,
                        "backendMode": "Strata (MoE Offload)",
                        "backendBinary": "strata",
                        "kvFormat": "k8v4"
                    }
                })),
            )
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e }))),
    }
}

async fn llm_chat(State(state): State<AppState>, Json(mut body): Json<Value>) -> Response {
    let active = state
        .active_model
        .read()
        .ok()
        .and_then(|g| g.clone())
        .or_else(|| body["model"].as_str().map(normalize_strata_model_id))
        .unwrap_or_else(|| "inkling-2-mini-ud-q4_k_m".to_string());

    body["model"] = Value::String(normalize_strata_model_id(&active));
    if body.get("repeat_penalty").is_none() {
        body["repeat_penalty"] = json!(1.15);
    }
    if body.get("presence_penalty").is_none() {
        body["presence_penalty"] = json!(0.15);
    }
    if body.get("frequency_penalty").is_none() {
        body["frequency_penalty"] = json!(0.1);
    }

    let is_stream = body["stream"].as_bool().unwrap_or(false);
    let url = format!("{}/chat/completions", state.strata.base_url);
    let res = match state.strata.http.post(&url).json(&body).send().await {
        Ok(r) => r,
        Err(e) => {
            return (StatusCode::BAD_GATEWAY, Json(json!({ "ok": false, "error": e.to_string() }))).into_response();
        }
    };

    if !res.status().is_success() {
        let code = res.status();
        let text = res.text().await.unwrap_or_default();
        return (code, Json(json!({ "ok": false, "error": text }))).into_response();
    }

    if is_stream {
        let byte_stream = res.bytes_stream();
        let mut response = Response::new(Body::from_stream(byte_stream));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream; charset=utf-8"),
        );
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        );
        response
    } else {
        let val = res.json::<Value>().await.unwrap_or_else(|_| json!({ "ok": false }));
        (StatusCode::OK, Json(val)).into_response()
    }
}

async fn list_workspaces(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "activeWorkspaceId": "default",
        "workspaces": [{
            "id": "default",
            "name": "ABYX Workspace",
            "path": state.workspace_root.to_string_lossy(),
        }]
    }))
}

async fn list_workspace_files(State(state): State<AppState>) -> Json<Value> {
    match state.gateway.execute("ui", "list_directory", json!({ "path": "." }), crate::security::policy::PolicyMode::ReadOnly, tokio_util::sync::CancellationToken::new()).await {
        Ok(v) => {
            let files = v["entries"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|e| e["name"].as_str().map(|s| json!({ "path": s, "isDir": e["isDir"] }))).collect::<Vec<_>>())
                .unwrap_or_default();
            Json(json!({ "ok": true, "files": files }))
        }
        Err(e) => Json(json!({ "ok": false, "error": e })),
    }
}

#[derive(Deserialize)]
struct OpenFileReq {
    path: String,
}

async fn open_workspace_file(State(state): State<AppState>, Json(body): Json<OpenFileReq>) -> (StatusCode, Json<Value>) {
    match state.gateway.path_guard.resolve_safe_path(&body.path) {
        Ok(safe) => match tokio::fs::read_to_string(&safe).await {
            Ok(content) => (StatusCode::OK, Json(json!({ "ok": true, "path": body.path, "content": content }))),
            Err(e) => (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": e.to_string() }))),
        },
        Err(e) => (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": e }))),
    }
}

#[derive(Deserialize)]
struct SaveFileReq {
    path: String,
    content: String,
}

async fn save_workspace_file(State(state): State<AppState>, Json(body): Json<SaveFileReq>) -> (StatusCode, Json<Value>) {
    match state.gateway.path_guard.resolve_safe_path(&body.path) {
        Ok(safe) => match tokio::fs::write(&safe, &body.content).await {
            Ok(_) => (StatusCode::OK, Json(json!({ "ok": true, "path": body.path }))),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e.to_string() }))),
        },
        Err(e) => (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": e }))),
    }
}

#[derive(Deserialize)]
struct GitExecReq {
    args: Vec<String>,
}

async fn git_exec(State(state): State<AppState>, Json(body): Json<GitExecReq>) -> (StatusCode, Json<Value>) {
    let allowed = ["status", "diff", "log", "branch"];
    let first = body.args.first().map(String::as_str).unwrap_or("");
    if !allowed.contains(&first) {
        return (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": "Only read-only git commands are allowed" })));
    }
    let refs: Vec<&str> = body.args.iter().map(String::as_str).collect();
    match state.gateway.run_git(&refs).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e }))),
    }
}
