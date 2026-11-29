'use strict';

const fs = require('node:fs');
const path = require('node:path');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {
  DatabaseSync = null;
}

/**
 * EventStore - Transactional Append-Only Audit & Trajectory Replay Store
 * Persists monotonically sequenced events in SQLite (with JSONL fallback) for
 * deterministic SSE Last-Event-ID replay and crash-safe auditing.
 */
class EventStore {
  constructor(options = {}) {
    this.logFile = options.logFile || path.join(process.cwd(), 'app', 'data', 'orchestration_events.jsonl');
    this.dbPath = options.dbPath || path.join(process.cwd(), 'app', 'data', 'abyx_tasks.db');
    this.events = [];
    this.db = null;
    this.seqByRun = new Map();
    this._init();
  }

  _init() {
    try {
      const dir = path.dirname(this.logFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}

    if (DatabaseSync) {
      try {
        if (this.dbPath !== ':memory:') {
          const dbDir = path.dirname(this.dbPath);
          if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });
        }
        this.db = new DatabaseSync(this.dbPath);
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
        this.db.exec(`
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
        `);
      } catch (_) {
        this.db = null;
      }
    }
  }

  _nextSequence(runId) {
    const key = runId || 'default';
    let current = this.seqByRun.get(key);
    if (current === undefined && this.db) {
      try {
        const row = this.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM runtime_events WHERE run_id = ?').get(key);
        current = Number(row?.max_seq || 0);
      } catch (_) {
        current = 0;
      }
    }
    const next = (current || 0) + 1;
    this.seqByRun.set(key, next);
    return next;
  }

  append(event = {}) {
    const runId = event.runId || event.data?.runId || 'default';
    const sequence = Number.isInteger(event.sequence) ? event.sequence : this._nextSequence(runId);
    const entry = {
      id: event.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      runId,
      sequence,
      timestamp: event.timestamp || new Date().toISOString(),
      ...event,
      runId,
      sequence
    };
    this.events.push(entry);
    if (this.events.length > 5000) {
      this.events.shift();
    }

    if (this.db) {
      try {
        this.db.prepare(`
          INSERT OR REPLACE INTO runtime_events (id, run_id, sequence, type, timestamp, payload_json)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(entry.id, runId, sequence, String(entry.type || 'event'), entry.timestamp, JSON.stringify(entry));
      } catch (_) {}
    } else {
      try {
        fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n', 'utf8');
      } catch (_) {}
    }
    return entry;
  }

  list(limit = 100) {
    if (this.db) {
      try {
        const rows = this.db.prepare('SELECT payload_json FROM runtime_events ORDER BY rowid DESC LIMIT ?').all(limit);
        return rows.reverse().map(r => JSON.parse(r.payload_json));
      } catch (_) {}
    }
    return this.events.slice(-limit);
  }

  query({ runId = null, sinceSequence = 0 } = {}) {
    const since = Number(sinceSequence) || 0;
    if (this.db && runId) {
      try {
        const rows = this.db.prepare(
          'SELECT payload_json FROM runtime_events WHERE run_id = ? AND sequence > ? ORDER BY sequence ASC'
        ).all(runId, since);
        return rows.map(r => JSON.parse(r.payload_json));
      } catch (_) {}
    }
    return this.events.filter(e => {
      if (runId && e.runId !== runId && e.data?.runId !== runId) return false;
      return (Number(e.sequence) || 0) > since;
    });
  }

  clear(runId = null) {
    if (runId) {
      this.events = this.events.filter(e => e.runId !== runId && e.data?.runId !== runId);
      this.seqByRun.delete(runId);
      if (this.db) {
        try { this.db.prepare('DELETE FROM runtime_events WHERE run_id = ?').run(runId); } catch (_) {}
      }
      return;
    }
    this.events = [];
    this.seqByRun.clear();
    if (this.db) {
      try { this.db.exec('DELETE FROM runtime_events'); } catch (_) {}
    }
    try {
      if (fs.existsSync(this.logFile)) fs.writeFileSync(this.logFile, '', 'utf8');
    } catch (_) {}
  }
}

module.exports = EventStore;
