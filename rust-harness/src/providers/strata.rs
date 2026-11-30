use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use reqwest::Client;
use serde_json::{json, Value};
use tokio::process::Command;

use crate::providers::moe::normalize_strata_model_id;

#[derive(Clone)]
pub struct StrataClient {
    pub http: Client,
    pub base_url: String,
    pub port: u16,
}

impl StrataClient {
    pub fn new(port: u16) -> Self {
        let http = Client::builder()
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            http,
            base_url: format!("http://127.0.0.1:{port}/v1"),
            port,
        }
    }

    pub async fn health_check(&self) -> Result<Option<String>, String> {
        let url = format!("{}/models", self.base_url);
        let res = self
            .http
            .get(&url)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .map_err(|e| format!("Strata unreachable at {url}: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("Strata /models returned HTTP {}", res.status()));
        }
        let body: Value = res.json().await.map_err(|e| e.to_string())?;
        let first_id = body["data"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|m| m["id"].as_str())
            .map(|s| s.to_string());
        Ok(first_id)
    }

    pub async fn ensure_running(&self, model_path: &Path, context_size: usize) -> Result<String, String> {
        if let Ok(Some(active)) = self.health_check().await {
            return Ok(active);
        }

        let model_str = model_path.to_string_lossy().to_string();
        let ctx_str = context_size.max(65536).to_string();

        #[cfg(windows)]
        let mut child = {
            let cmd_line = format!(
                "strata launch --model-path \"{}\" --context {} --kv k8v4 --parallel 1 --vision off --mtp on --tune quick --port {} --no-tui --restart --yes",
                model_str, ctx_str, self.port
            );
            Command::new("cmd")
                .args(["/C", &cmd_line])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("Failed to spawn Strata: {e}"))?
        };

        #[cfg(not(windows))]
        let mut child = Command::new("strata")
            .args([
                "launch",
                "--model-path",
                &model_str,
                "--context",
                &ctx_str,
                "--kv",
                "k8v4",
                "--parallel",
                "1",
                "--vision",
                "off",
                "--mtp",
                "on",
                "--tune",
                "quick",
                "--port",
                &self.port.to_string(),
                "--no-tui",
                "--restart",
                "--yes",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to spawn Strata: {e}"))?;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(750)).await;
            if let Ok(Some(model_id)) = self.health_check().await {
                let _ = child.try_wait();
                return Ok(model_id);
            }
        }
        Err("Timed out waiting for Strata to start on port 8080".to_string())
    }

    pub async fn chat(
        &self,
        model: &str,
        messages: Vec<Value>,
        tools: Option<Vec<Value>>,
        max_tokens: u64,
        temperature: f64,
    ) -> Result<Value, String> {
        let model_id = normalize_strata_model_id(model);
        let mut payload = json!({
            "model": model_id,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "repeat_penalty": 1.15,
            "presence_penalty": 0.15,
            "frequency_penalty": 0.1,
            "stream": false
        });
        if let Some(t) = tools {
            if !t.is_empty() {
                payload["tools"] = Value::Array(t);
            }
        }
        let res = self
            .http
            .post(format!("{}/chat/completions", self.base_url))
            .json(&payload)
            .timeout(Duration::from_secs(300))
            .send()
            .await
            .map_err(|e| format!("Strata request failed: {e}"))?;
        if !res.status().is_success() {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            return Err(format!("Strata HTTP {status}: {text}"));
        }
        res.json::<Value>().await.map_err(|e| e.to_string())
    }
}
