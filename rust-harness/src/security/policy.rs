use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use chrono::Utc;
use serde_json::Value;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::types::ApprovalRequest;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyMode {
    ReadOnly,
    ApprovalRequired,
    SupervisedBuild,
}

impl PolicyMode {
    pub fn from_str_lossy(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "plan" | "read_only" | "readonly" => Self::ReadOnly,
            "supervised_build" | "supervised" => Self::SupervisedBuild,
            _ => Self::ApprovalRequired,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::ApprovalRequired => "approval_required",
            Self::SupervisedBuild => "supervised_build",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyDecision {
    Allow,
    RequireApproval,
    Deny,
}

pub struct PolicyEngine {
    pending: Arc<Mutex<HashMap<String, (ApprovalRequest, oneshot::Sender<bool>)>>>,
}

impl PolicyEngine {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn evaluate(&self, mode: PolicyMode, risk_category: &str) -> PolicyDecision {
        match mode {
            PolicyMode::ReadOnly => match risk_category {
                "filesystem_read" | "search" | "git_read" | "readonly" => PolicyDecision::Allow,
                _ => PolicyDecision::Deny,
            },
            PolicyMode::ApprovalRequired => match risk_category {
                "filesystem_read" | "search" | "git_read" | "readonly" => PolicyDecision::Allow,
                _ => PolicyDecision::RequireApproval,
            },
            PolicyMode::SupervisedBuild => match risk_category {
                "destructive" | "terminal" | "external" => PolicyDecision::RequireApproval,
                _ => PolicyDecision::Allow,
            },
        }
    }

    pub async fn request_approval(
        &self,
        run_id: &str,
        tool: &str,
        args: Value,
        reason: &str,
    ) -> Result<bool, String> {
        let id = format!("apr_{}", Uuid::new_v4().simple());
        let req = ApprovalRequest {
            id: id.clone(),
            run_id: run_id.to_string(),
            tool: tool.to_string(),
            args,
            reason: reason.to_string(),
            status: "pending".to_string(),
            created_at: Utc::now().to_rfc3339(),
        };
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().map_err(|_| "Policy lock poisoned")?;
            guard.insert(id, (req, tx));
        }
        rx.await.map_err(|_| "Approval channel closed".to_string())
    }

    pub fn list_pending(&self) -> Vec<ApprovalRequest> {
        let guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.values().map(|(req, _)| req.clone()).collect()
    }

    pub fn resolve(&self, approval_id: &str, approved: bool) -> bool {
        let removed = {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(approval_id)
        };
        if let Some((_req, tx)) = removed {
            let _ = tx.send(approved);
            true
        } else {
            false
        }
    }
}
