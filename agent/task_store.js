'use strict';

const fs = require('node:fs');
const path = require('node:path');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {}

/**
 * TaskStore - Durable Multi-Agent Task & Event Persistence
 * Uses SQLite (with WAL + transactions + append-only task_events) when available,
 * and falls back to atomic write-and-rename JSON persistence if SQLite is unavailable.
 */
class TaskStore {
  constructor(options = {}) {
    this.storagePath = options.storagePath || path.join(process.cwd(), 'app', 'data', 'orchestrations.json');
    this.dbPath = options.dbPath || this.storagePath.replace(/\.json$/i, '.sqlite');
    this.tasks = new Map();
    this.db = null;

    if (DatabaseSync) {
      try {
        const dir = path.dirname(this.dbPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        this.db = new DatabaseSync(this.dbPath);
        this.db.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS orchestrations_tasks (
            id TEXT PRIMARY KEY,
            run_id TEXT DEFAULT 'default',
            description TEXT,
            agent_id TEXT,
            dependencies_json TEXT,
            priority INTEGER,
            status TEXT,
            result TEXT,
            error TEXT,
            verification_json TEXT,
            verification_steps_json TEXT,
            metadata_json TEXT,
            created_at TEXT,
            started_at TEXT,
            completed_at TEXT
          );
          CREATE TABLE IF NOT EXISTS task_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            run_id TEXT DEFAULT 'default',
            event_type TEXT NOT NULL,
            payload_json TEXT,
            timestamp TEXT NOT NULL
          );
        `);
        this._loadFromSqlite();
      } catch (err) {
        console.warn('[TaskStore] SQLite init failed, falling back to atomic JSON:', err.message);
        this.db = null;
        this._load();
      }
    } else {
      this._load();
    }
  }

  _loadFromSqlite() {
    const rows = this.db.prepare('SELECT * FROM orchestrations_tasks ORDER BY created_at ASC').all();
    for (const r of rows) {
      this.tasks.set(r.id, {
        id: r.id,
        runId: r.run_id || 'default',
        description: r.description,
        agentId: r.agent_id || 'coder',
        dependencies: JSON.parse(r.dependencies_json || '[]'),
        priority: r.priority ?? 1,
        status: r.status || 'pending',
        result: r.result || null,
        error: r.error || null,
        verification: r.verification_json ? JSON.parse(r.verification_json) : null,
        verificationSteps: r.verification_steps_json ? JSON.parse(r.verification_steps_json) : null,
        metadata: r.metadata_json ? JSON.parse(r.metadata_json) : {},
        createdAt: r.created_at,
        startedAt: r.started_at || null,
        completedAt: r.completed_at || null
      });
    }
  }

  _upsertSqlite(task, eventType = 'task_updated') {
    if (!this.db) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO orchestrations_tasks (
          id, run_id, description, agent_id, dependencies_json, priority, status,
          result, error, verification_json, verification_steps_json, metadata_json,
          created_at, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          run_id = excluded.run_id,
          description = excluded.description,
          agent_id = excluded.agent_id,
          dependencies_json = excluded.dependencies_json,
          priority = excluded.priority,
          status = excluded.status,
          result = excluded.result,
          error = excluded.error,
          verification_json = excluded.verification_json,
          verification_steps_json = excluded.verification_steps_json,
          metadata_json = excluded.metadata_json,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at
      `).run(
        task.id,
        task.runId || 'default',
        task.description || '',
        task.agentId || 'coder',
        JSON.stringify(task.dependencies || []),
        task.priority ?? 1,
        task.status || 'pending',
        task.result !== null && task.result !== undefined ? String(task.result) : null,
        task.error !== null && task.error !== undefined ? String(task.error) : null,
        task.verification ? JSON.stringify(task.verification) : null,
        task.verificationSteps ? JSON.stringify(task.verificationSteps) : null,
        JSON.stringify(task.metadata || {}),
        task.createdAt,
        task.startedAt || null,
        task.completedAt || null
      );

      this.db.prepare(`
        INSERT INTO task_events (task_id, run_id, event_type, payload_json, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        task.id,
        task.runId || 'default',
        eventType,
        JSON.stringify({ status: task.status, error: task.error || null }),
        new Date().toISOString()
      );
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      console.warn('[TaskStore] SQLite transaction failed:', err.message);
    }
  }

  _load() {
    try {
      if (fs.existsSync(this.storagePath)) {
        const raw = fs.readFileSync(this.storagePath, 'utf8');
        const data = JSON.parse(raw);
        if (Array.isArray(data)) {
          data.forEach(t => this.tasks.set(t.id, t));
        }
      }
    } catch (err) {
      console.warn('[TaskStore] Failed to load JSON store:', err.message);
    }
  }

  _save() {
    if (this.db) return;
    try {
      const dir = path.dirname(this.storagePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.storagePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(Array.from(this.tasks.values()), null, 2), 'utf8');
      fs.renameSync(tmpPath, this.storagePath);
    } catch (err) {
      console.warn('[TaskStore] Failed to persist JSON store:', err.message);
    }
  }

  createTask({ id, runId = 'default', description, agentId = 'coder', dependencies = [], priority = 1, status = 'pending', result = null, error = null, verification = null, verificationSteps = null, metadata = {} }) {
    const taskId = id || `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const task = {
      id: taskId,
      runId,
      description,
      agentId,
      dependencies: Array.isArray(dependencies) ? dependencies : [],
      priority,
      status: status || 'pending',
      result: result || null,
      error: error || null,
      verification,
      verificationSteps: Array.isArray(verificationSteps) ? verificationSteps : null,
      createdAt: new Date().toISOString(),
      startedAt: status === 'completed' ? new Date().toISOString() : null,
      completedAt: status === 'completed' ? new Date().toISOString() : null,
      metadata
    };
    this.tasks.set(taskId, task);
    this._upsertSqlite(task, 'task_created');
    this._save();
    return task;
  }

  getTask(id) {
    return this.tasks.get(id) || null;
  }

  updateTask(id, updates = {}) {
    const task = this.tasks.get(id);
    if (!task) return null;
    Object.assign(task, updates);
    this.tasks.set(id, task);
    this._upsertSqlite(task, 'task_updated');
    this._save();
    return task;
  }

  setTaskStatus(id, status, extra = {}) {
    const task = this.tasks.get(id);
    if (!task) return null;
    task.status = status;
    if (status === 'running' && !task.startedAt) task.startedAt = new Date().toISOString();
    if (['completed', 'failed', 'skipped'].includes(status)) task.completedAt = new Date().toISOString();
    Object.assign(task, extra);
    this.tasks.set(id, task);
    this._upsertSqlite(task, `status:${status}`);
    this._save();
    return task;
  }

  listTasks(runId = null) {
    const all = Array.from(this.tasks.values());
    return runId ? all.filter(t => t.runId === runId) : all;
  }

  listTaskEvents(taskId) {
    if (!this.db) return [];
    return this.db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC').all(taskId);
  }

  listOrchestrations(limit = 50) {
    return this.listTasks().slice(-limit);
  }

  getOrchestration(id) {
    return this.getTask(id);
  }

  clear(runId = null) {
    if (runId) {
      for (const [id, t] of this.tasks.entries()) {
        if (t.runId === runId) this.tasks.delete(id);
      }
      if (this.db) {
        try { this.db.prepare('DELETE FROM orchestrations_tasks WHERE run_id = ?').run(runId); } catch (_) {}
      }
    } else {
      this.tasks.clear();
      if (this.db) {
        try { this.db.exec('DELETE FROM orchestrations_tasks'); } catch (_) {}
      }
    }
    this._save();
  }
}

module.exports = TaskStore;
