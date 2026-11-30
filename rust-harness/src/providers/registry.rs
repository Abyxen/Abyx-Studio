use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::providers::strata::StrataClient;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilityCard {
    pub id: String,
    pub name: String,
    pub endpoint: String,
    pub classification: String,
    pub health: String,
    pub last_check: Option<String>,
    pub latency_ms: Option<u128>,
    pub credential_state: String,
    pub context_window: usize,
    pub capabilities: Value,
    pub privacy_note: String,
    pub availability: String,
}

pub fn default_provider_cards() -> Vec<ProviderCapabilityCard> {
    vec![
        ProviderCapabilityCard {
            id: "strata".to_string(),
            name: "Strata (MoE Offload)".to_string(),
            endpoint: "http://127.0.0.1:8080/v1".to_string(),
            classification: "local".to_string(),
            health: "unchecked".to_string(),
            last_check: None,
            latency_ms: None,
            credential_state: "not_required".to_string(),
            context_window: 65536,
            capabilities: json!({
                "text": true, "vision": false, "audio": false,
                "tools": true, "json": true, "streaming": true, "reasoning": true
            }),
            privacy_note: "Local execution on this machine; prompts and files do not leave localhost.".to_string(),
            availability: "available".to_string(),
        },
        ProviderCapabilityCard {
            id: "ollama".to_string(),
            name: "Ollama (Dense Local)".to_string(),
            endpoint: "http://127.0.0.1:11434".to_string(),
            classification: "local".to_string(),
            health: "unchecked".to_string(),
            last_check: None,
            latency_ms: None,
            credential_state: "not_required".to_string(),
            context_window: 32768,
            capabilities: json!({
                "text": true, "vision": true, "audio": false,
                "tools": true, "json": true, "streaming": true, "reasoning": true
            }),
            privacy_note: "Local execution on this machine; prompts and files do not leave localhost.".to_string(),
            availability: "available".to_string(),
        },
        ProviderCapabilityCard {
            id: "openai".to_string(),
            name: "OpenAI".to_string(),
            endpoint: "https://api.openai.com/v1".to_string(),
            classification: "cloud".to_string(),
            health: "unchecked".to_string(),
            last_check: None,
            latency_ms: None,
            credential_state: if std::env::var("OPENAI_API_KEY").is_ok() { "configured" } else { "missing" }.to_string(),
            context_window: 128000,
            capabilities: json!({
                "text": true, "vision": true, "audio": true,
                "tools": true, "json": true, "streaming": true, "reasoning": true
            }),
            privacy_note: "Cloud API; prompts and context are sent to external servers.".to_string(),
            availability: if std::env::var("OPENAI_API_KEY").is_ok() { "available" } else { "unconfigured" }.to_string(),
        },
        ProviderCapabilityCard {
            id: "anthropic".to_string(),
            name: "Anthropic".to_string(),
            endpoint: "https://api.anthropic.com/v1".to_string(),
            classification: "cloud".to_string(),
            health: "unchecked".to_string(),
            last_check: None,
            latency_ms: None,
            credential_state: if std::env::var("ANTHROPIC_API_KEY").is_ok() { "configured" } else { "missing" }.to_string(),
            context_window: 200000,
            capabilities: json!({
                "text": true, "vision": true, "audio": false,
                "tools": true, "json": true, "streaming": true, "reasoning": true
            }),
            privacy_note: "Cloud API; prompts and context are sent to external servers.".to_string(),
            availability: if std::env::var("ANTHROPIC_API_KEY").is_ok() { "available" } else { "unconfigured" }.to_string(),
        },
    ]
}

pub async fn test_provider_connection(provider_id: &str, strata: &StrataClient) -> Value {
    let start = std::time::Instant::now();
    match provider_id {
        "strata" => match strata.health_check().await {
            Ok(model) => json!({
                "ok": true,
                "providerId": "strata",
                "latencyMs": start.elapsed().as_millis(),
                "models": model.map(|id| vec![json!({ "id": id, "name": id })]).unwrap_or_default(),
                "checkedAt": chrono::Utc::now().to_rfc3339(),
            }),
            Err(e) => json!({
                "ok": false,
                "providerId": "strata",
                "latencyMs": start.elapsed().as_millis(),
                "error": e,
                "checkedAt": chrono::Utc::now().to_rfc3339(),
            }),
        },
        "ollama" => match strata
            .http
            .get("http://127.0.0.1:11434/api/tags")
            .timeout(std::time::Duration::from_secs(3))
            .send()
            .await
        {
            Ok(res) if res.status().is_success() => {
                let data: Value = res.json().await.unwrap_or_default();
                let models = data["models"].as_array().cloned().unwrap_or_default();
                json!({
                    "ok": true,
                    "providerId": "ollama",
                    "latencyMs": start.elapsed().as_millis(),
                    "models": models,
                    "checkedAt": chrono::Utc::now().to_rfc3339(),
                })
            }
            Ok(res) => json!({
                "ok": false,
                "providerId": "ollama",
                "latencyMs": start.elapsed().as_millis(),
                "error": format!("Ollama HTTP {}", res.status()),
                "checkedAt": chrono::Utc::now().to_rfc3339(),
            }),
            Err(e) => json!({
                "ok": false,
                "providerId": "ollama",
                "latencyMs": start.elapsed().as_millis(),
                "error": e.to_string(),
                "checkedAt": chrono::Utc::now().to_rfc3339(),
            }),
        },
        other => json!({
            "ok": false,
            "providerId": other,
            "error": "Live connection test requires configured API key in profile vault.",
            "checkedAt": chrono::Utc::now().to_rfc3339(),
        }),
    }
}
