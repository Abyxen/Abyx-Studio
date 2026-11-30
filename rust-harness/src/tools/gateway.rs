use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use serde_json::{json, Value};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use walkdir::WalkDir;

use crate::security::path_guard::PathGuard;
use crate::security::policy::{PolicyDecision, PolicyEngine, PolicyMode};
use crate::types::ToolDefinition;

const MAX_OUTPUT_BYTES: usize = 64 * 1024;

pub struct ToolGateway {
    pub path_guard: PathGuard,
    pub policy: Arc<PolicyEngine>,
    tools: RwLock<HashMap<String, ToolDefinition>>,
}

impl ToolGateway {
    pub fn new(path_guard: PathGuard, policy: Arc<PolicyEngine>) -> Self {
        let mut map = HashMap::new();
        let builtins = vec![
            (
                "read_file",
                "Read UTF-8 file contents inside the workspace",
                "filesystem_read",
                json!({ "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] }),
            ),
            (
                "write_file",
                "Create or overwrite a file inside the workspace",
                "filesystem_write",
                json!({ "type": "object", "properties": { "path": { "type": "string" }, "content": { "type": "string" } }, "required": ["path", "content"] }),
            ),
            (
                "edit_file",
                "Replace target substring in a workspace file",
                "filesystem_write",
                json!({ "type": "object", "properties": { "path": { "type": "string" }, "target": { "type": "string" }, "replacement": { "type": "string" } }, "required": ["path", "target", "replacement"] }),
            ),
            (
                "list_directory",
                "List files in a workspace directory",
                "filesystem_read",
                json!({ "type": "object", "properties": { "path": { "type": "string" } } }),
            ),
            (
                "search_content",
                "Search for a substring across workspace files",
                "search",
                json!({ "type": "object", "properties": { "query": { "type": "string" } }, "required": ["query"] }),
            ),
            (
                "run_command",
                "Execute a command in the workspace with timeout and cancellation",
                "terminal",
                json!({ "type": "object", "properties": { "command": { "type": "string" } }, "required": ["command"] }),
            ),
            (
                "git_status",
                "Inspect git working tree status",
                "git_read",
                json!({ "type": "object", "properties": {} }),
            ),
            (
                "git_diff",
                "Inspect git diff",
                "git_read",
                json!({ "type": "object", "properties": {} }),
            ),
        ];

        for (id, desc, risk, params) in builtins {
            map.insert(
                id.to_string(),
                ToolDefinition {
                    id: id.to_string(),
                    name: id.to_string(),
                    description: desc.to_string(),
                    risk_category: risk.to_string(),
                    parameters: params,
                    timeout_ms: 30_000,
                    max_output_bytes: MAX_OUTPUT_BYTES,
                    supports_cancellation: true,
                    enabled: true,
                    provenance: "abyx-rust-core".to_string(),
                },
            );
        }

        Self {
            path_guard,
            policy,
            tools: RwLock::new(map),
        }
    }

    pub fn list_tools(&self) -> Vec<ToolDefinition> {
        let guard = self.tools.read().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<_> = guard.values().cloned().collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> bool {
        let mut guard = self.tools.write().unwrap_or_else(|e| e.into_inner());
        if let Some(t) = guard.get_mut(id) {
            t.enabled = enabled;
            true
        } else {
            false
        }
    }

    pub fn openai_tool_schemas(&self) -> Vec<Value> {
        self.list_tools()
            .into_iter()
            .filter(|t| t.enabled)
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.id,
                        "description": t.description,
                        "parameters": t.parameters
                    }
                })
            })
            .collect()
    }

    pub async fn execute(
        &self,
        run_id: &str,
        tool_name: &str,
        args: Value,
        mode: PolicyMode,
        cancel: CancellationToken,
    ) -> Result<Value, String> {
        let def = {
            let guard = self.tools.read().map_err(|_| "Tool lock poisoned")?;
            guard.get(tool_name).cloned()
        }
        .ok_or_else(|| format!("Unknown tool '{tool_name}'"))?;

        if !def.enabled {
            return Err(format!("Tool '{tool_name}' is disabled"));
        }

        match self.policy.evaluate(mode, &def.risk_category) {
            PolicyDecision::Deny => {
                return Err(format!(
                    "Tool '{tool_name}' denied in '{}' mode",
                    mode.as_str()
                ));
            }
            PolicyDecision::RequireApproval => {
                let reason = format!("Execute {tool_name}");
                let approved = tokio::select! {
                    _ = cancel.cancelled() => return Err("Cancelled while waiting for approval".to_string()),
                    res = self.policy.request_approval(run_id, tool_name, args.clone(), &reason) => res?,
                };
                if !approved {
                    return Err(format!("User denied tool '{tool_name}'"));
                }
            }
            PolicyDecision::Allow => {}
        }

        let fut = self.dispatch_inner(tool_name, args, cancel.clone());
        let raw = tokio::select! {
            _ = cancel.cancelled() => return Err("Tool execution cancelled".to_string()),
            res = tokio::time::timeout(Duration::from_millis(def.timeout_ms), fut) => {
                res.map_err(|_| format!("Tool '{tool_name}' timed out after {}ms", def.timeout_ms))??
            }
        };

        Ok(bound_output(raw, def.max_output_bytes))
    }

    async fn dispatch_inner(
        &self,
        tool_name: &str,
        args: Value,
        cancel: CancellationToken,
    ) -> Result<Value, String> {
        match tool_name {
            "read_file" => {
                let p = args["path"].as_str().ok_or("Missing 'path'")?;
                let safe = self.path_guard.resolve_safe_path(p)?;
                let content = tokio::fs::read_to_string(&safe)
                    .await
                    .map_err(|e| format!("Failed to read file: {e}"))?;
                Ok(json!({ "ok": true, "path": safe.to_string_lossy(), "content": content }))
            }
            "write_file" => {
                let p = args["path"].as_str().ok_or("Missing 'path'")?;
                let content = args["content"].as_str().ok_or("Missing 'content'")?;
                let safe = self.path_guard.resolve_safe_path(p)?;
                if let Some(parent) = safe.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                tokio::fs::write(&safe, content)
                    .await
                    .map_err(|e| format!("Failed to write file: {e}"))?;
                Ok(json!({ "ok": true, "path": safe.to_string_lossy(), "bytes": content.len() }))
            }
            "edit_file" => {
                let p = args["path"].as_str().ok_or("Missing 'path'")?;
                let target = args["target"].as_str().ok_or("Missing 'target'")?;
                let replacement = args["replacement"].as_str().ok_or("Missing 'replacement'")?;
                let safe = self.path_guard.resolve_safe_path(p)?;
                let content = tokio::fs::read_to_string(&safe)
                    .await
                    .map_err(|e| format!("Failed to read file: {e}"))?;
                if !content.contains(target) {
                    return Err("Target substring not found in file".to_string());
                }
                let updated = content.replacen(target, replacement, 1);
                tokio::fs::write(&safe, &updated)
                    .await
                    .map_err(|e| format!("Failed to save edited file: {e}"))?;
                Ok(json!({ "ok": true, "path": safe.to_string_lossy() }))
            }
            "list_directory" => {
                let p = args["path"].as_str().unwrap_or(".");
                let safe = if p == "." {
                    self.path_guard.primary_root().to_path_buf()
                } else {
                    self.path_guard.resolve_safe_path(p)?
                };
                let mut entries = Vec::new();
                let mut rd = tokio::fs::read_dir(&safe)
                    .await
                    .map_err(|e| format!("read_dir failed: {e}"))?;
                while let Ok(Some(entry)) = rd.next_entry().await {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name == ".git" || name == "node_modules" || name == "target" {
                        continue;
                    }
                    let is_dir = entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
                    entries.push(json!({ "name": name, "isDir": is_dir }));
                    if entries.len() >= 200 {
                        break;
                    }
                }
                Ok(json!({ "ok": true, "entries": entries }))
            }
            "search_content" => {
                let query = args["query"].as_str().ok_or("Missing 'query'")?.to_string();
                let root = self.path_guard.primary_root().to_path_buf();
                let matches = tokio::task::spawn_blocking(move || {
                    let mut hits = Vec::new();
                    for entry in WalkDir::new(&root)
                        .max_depth(6)
                        .into_iter()
                        .filter_entry(|e| {
                            let n = e.file_name().to_string_lossy();
                            n != ".git" && n != "node_modules" && n != "target" && n != "dist"
                        })
                        .flatten()
                    {
                        if !entry.file_type().is_file() {
                            continue;
                        }
                        if let Ok(text) = std::fs::read_to_string(entry.path()) {
                            for (idx, line) in text.lines().enumerate() {
                                if line.contains(&query) {
                                    hits.push(json!({
                                        "file": entry.path().strip_prefix(&root).unwrap_or(entry.path()).to_string_lossy(),
                                        "line": idx + 1,
                                        "text": line.chars().take(180).collect::<String>()
                                    }));
                                    if hits.len() >= 50 {
                                        return hits;
                                    }
                                }
                            }
                        }
                    }
                    hits
                })
                .await
                .map_err(|e| e.to_string())?;
                Ok(json!({ "ok": true, "matches": matches }))
            }
            "run_command" => {
                let cmd = args["command"].as_str().ok_or("Missing 'command'")?;
                let lower = cmd.to_ascii_lowercase();
                if lower.contains("rm -rf /") || lower.contains("format ") || lower.contains("del /s /q c:\\") {
                    return Err("Dangerous command blocked by ToolGateway".to_string());
                }
                let root = self.path_guard.primary_root();
                #[cfg(windows)]
                let mut child = Command::new("powershell")
                    .args(["-NoProfile", "-Command", cmd])
                    .current_dir(root)
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| format!("Failed to spawn command: {e}"))?;
                #[cfg(not(windows))]
                let mut child = Command::new("sh")
                    .args(["-c", cmd])
                    .current_dir(root)
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| format!("Failed to spawn command: {e}"))?;

                let status = tokio::select! {
                    _ = cancel.cancelled() => {
                        let _ = child.kill().await;
                        return Err("Command cancelled".to_string());
                    }
                    res = child.wait() => res.map_err(|e| e.to_string())?,
                };
                Ok(json!({ "ok": status.success(), "exitCode": status.code() }))
            }
            "git_status" => self.run_git(&["status", "--short"]).await,
            "git_diff" => self.run_git(&["diff"]).await,
            _ => Err(format!("Tool '{tool_name}' has no handler")),
        }
    }

    pub async fn run_git(&self, args: &[&str]) -> Result<Value, String> {
        let out = Command::new("git")
            .args(args)
            .current_dir(self.path_guard.primary_root())
            .output()
            .await
            .map_err(|e| format!("git failed: {e}"))?;
        Ok(json!({
            "ok": out.status.success(),
            "stdout": String::from_utf8_lossy(&out.stdout).into_owned(),
            "stderr": String::from_utf8_lossy(&out.stderr).into_owned(),
        }))
    }
}

fn bound_output(val: Value, limit: usize) -> Value {
    let serialized = serde_json::to_string(&val).unwrap_or_default();
    if serialized.len() <= limit {
        return val;
    }
    let preview: String = serialized.chars().take(limit.saturating_sub(256)).collect();
    json!({
        "ok": true,
        "truncated": true,
        "maxOutputBytes": limit,
        "preview": preview
    })
}
