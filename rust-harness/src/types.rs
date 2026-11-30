use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Created,
    Queued,
    Planning,
    Running,
    WaitingApproval,
    ExecutingTool,
    WaitingModel,
    Paused,
    Cancelling,
    Completed,
    Failed,
    Cancelled,
    Blocked,
    RequiresVerification,
}

impl RunStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed
                | Self::Failed
                | Self::Cancelled
                | Self::Blocked
                | Self::RequiresVerification
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEvent {
    pub id: String,
    pub run_id: String,
    pub sequence: i64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub timestamp: String,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStats {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: Option<f64>,
    pub cost_mode: String,
}

impl Default for UsageStats {
    fn default() -> Self {
        Self {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            cost_usd: None,
            cost_mode: "reported".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_path: String,
    pub goal: String,
    pub mode: String,
    pub autonomy: String,
    pub model_strategy: String,
    pub requested_model: String,
    pub actual_provider: Option<String>,
    pub actual_model: Option<String>,
    pub fallback_reason: Option<String>,
    pub max_steps: usize,
    pub timeout_ms: u64,
    pub budget_usd: Option<f64>,
    pub plan_first: bool,
    pub acceptance_criteria: Vec<String>,
    pub attached_files: Vec<String>,
    pub status: RunStatus,
    pub files_changed: Vec<String>,
    pub usage: UsageStats,
    pub error: Option<String>,
    pub result: Option<String>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    pub id: String,
    pub name: String,
    pub description: String,
    pub risk_category: String,
    pub parameters: Value,
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub supports_cancellation: bool,
    pub enabled: bool,
    pub provenance: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    pub id: String,
    pub run_id: String,
    pub tool: String,
    pub args: Value,
    pub reason: String,
    pub status: String,
    pub created_at: String,
}
