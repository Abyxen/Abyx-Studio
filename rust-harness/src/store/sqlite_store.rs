use std::path::Path;
use std::sync::{Arc, Mutex};
use rusqlite::{params, Connection};
use serde_json::Value;
use chrono::Utc;
use uuid::Uuid;

use crate::types::RuntimeEvent;

#[derive(Clone)]
pub struct SqliteStore {
    conn: Arc<Mutex<Connection>>,
}

impl SqliteStore {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(db_path).map_err(|e| format!("SQLite open failed: {e}"))?;
        Self::init_conn(conn)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("SQLite mem open failed: {e}"))?;
        Self::init_conn(conn)
    }

    fn init_conn(conn: Connection) -> Result<Self, String> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS runtime_events (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                type TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                payload_json TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_runtime_events_run_seq
                ON runtime_events (run_id, sequence);
             CREATE TABLE IF NOT EXISTS mission_runs (
                id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                goal TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                record_json TEXT NOT NULL
             );",
        )
        .map_err(|e| format!("SQLite schema init failed: {e}"))?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn append_event(&self, run_id: &str, event_type: &str, data: Value) -> Result<RuntimeEvent, String> {
        let conn = self.conn.lock().map_err(|_| "DB lock poisoned")?;
        let max_seq: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sequence), 0) FROM runtime_events WHERE run_id = ?1",
                params![run_id],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let seq = max_seq + 1;
        let event = RuntimeEvent {
            id: format!("evt_{}", Uuid::new_v4().simple()),
            run_id: run_id.to_string(),
            sequence: seq,
            event_type: event_type.to_string(),
            timestamp: Utc::now().to_rfc3339(),
            data,
        };
        let json = serde_json::to_string(&event).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO runtime_events (id, run_id, sequence, type, timestamp, payload_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![event.id, event.run_id, event.sequence, event.event_type, event.timestamp, json],
        )
        .map_err(|e| format!("Failed to append event: {e}"))?;
        Ok(event)
    }

    pub fn query_events_since(&self, run_id: &str, since_seq: i64) -> Result<Vec<RuntimeEvent>, String> {
        let conn = self.conn.lock().map_err(|_| "DB lock poisoned")?;
        let mut stmt = conn
            .prepare(
                "SELECT payload_json FROM runtime_events
                 WHERE run_id = ?1 AND sequence > ?2
                 ORDER BY sequence ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![run_id, since_seq], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            if let Ok(raw) = item {
                if let Ok(parsed) = serde_json::from_str::<RuntimeEvent>(&raw) {
                    out.push(parsed);
                }
            }
        }
        Ok(out)
    }

    pub fn upsert_run_json(&self, run_id: &str, status: &str, goal: &str, record_json: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "DB lock poisoned")?;
        conn.execute(
            "INSERT INTO mission_runs (id, status, goal, updated_at, record_json)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                updated_at = excluded.updated_at,
                record_json = excluded.record_json",
            params![run_id, status, goal, Utc::now().to_rfc3339(), record_json],
        )
        .map_err(|e| format!("Failed to upsert run: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replays_monotonic_events() {
        let store = SqliteStore::open_in_memory().unwrap();
        let e1 = store.append_event("r1", "run:created", serde_json::json!({"status":"created"})).unwrap();
        let e2 = store.append_event("r1", "run:status", serde_json::json!({"status":"running"})).unwrap();
        assert_eq!(e1.sequence, 1);
        assert_eq!(e2.sequence, 2);
        let replayed = store.query_events_since("r1", 1).unwrap();
        assert_eq!(replayed.len(), 1);
        assert_eq!(replayed[0].sequence, 2);
    }
}
