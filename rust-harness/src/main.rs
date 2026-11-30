mod providers {
    pub mod moe;
    pub mod registry;
    pub mod strata;
}
mod runtime {
    pub mod controller;
}
mod security {
    pub mod path_guard;
    pub mod policy;
}
mod server {
    pub mod routes;
}
mod store {
    pub mod sqlite_store;
}
mod tools {
    pub mod gateway;
}
mod types;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use crate::providers::strata::StrataClient;
use crate::runtime::controller::RuntimeController;
use crate::security::path_guard::PathGuard;
use crate::security::policy::PolicyEngine;
use crate::server::routes::{build_router, AppState};
use crate::store::sqlite_store::SqliteStore;
use crate::tools::gateway::ToolGateway;

#[tokio::main]
async fn main() {
    let mut port: u16 = 1420;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--port" {
            if let Some(p) = args.next().and_then(|s| s.parse::<u16>().ok()) {
                port = p;
            }
        }
    }

    let workspace_root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let models_dir = workspace_root.join("app").join("llm-models");
    let dist_dir = workspace_root.join("app").join("dist");
    let db_path = workspace_root.join("app").join("data").join("abyx_rust_harness.db");

    let store = SqliteStore::open(&db_path).expect("Failed to initialize SQLite runtime store");
    let path_guard = PathGuard::new(vec![workspace_root.clone()]);
    let policy = Arc::new(PolicyEngine::new());
    let gateway = Arc::new(ToolGateway::new(path_guard, Arc::clone(&policy)));
    let strata = StrataClient::new(8080);
    let controller = Arc::new(RuntimeController::new(store, Arc::clone(&gateway), strata.clone()));

    let state = AppState {
        workspace_root: workspace_root.clone(),
        models_dir,
        controller,
        gateway,
        policy,
        strata,
        active_model: Arc::new(RwLock::new(None)),
    };

    let app = build_router(state, dist_dir);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    println!("ABYX Rust Harness listening on http://{addr}");
    println!("Workspace root: {}", workspace_root.display());

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind TCP listener");
    axum::serve(listener, app).await.expect("Server error");
}
