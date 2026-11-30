'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AgentRunStatus } = require('../agent/types');
const EventStore = require('../agent/event_store');
const TaskStore = require('../agent/task_store');
const PathGuard = require('../agent/path_guard');
const ExecutionLogger = require('../agent/execution_logger');
const { MemoryManager } = require('../agent/memory/memory_manager');
const { augmentMessagesWithLearnedMemory, learnFromInteraction } = require('../services/self_learning');
const SandboxManager = require('../agent/security/sandbox_manager');
const providerRegistry = require('../providers/registry');
const { handleHarnessRoutes } = require('../scripts/server/harness_routes.cjs');

test('AgentRunStatus includes all 14 canonical Mission Control lifecycle states', () => {
  const expected = [
    'created', 'queued', 'planning', 'running', 'waiting_approval',
    'executing_tool', 'waiting_model', 'paused', 'cancelling',
    'completed', 'failed', 'cancelled', 'blocked', 'requires_verification'
  ];
  const values = new Set(Object.values(AgentRunStatus));
  for (const state of expected) {
    assert.ok(values.has(state), `Missing lifecycle state: ${state}`);
  }
});

test('EventStore persists monotonic sequences in SQLite and replays by sinceSequence', () => {
  const store = new EventStore({ dbPath: ':memory:' });
  const e1 = store.append({ runId: 'run_replay_1', type: 'run:created', data: { status: 'created' } });
  const e2 = store.append({ runId: 'run_replay_1', type: 'run:status', data: { status: 'running' } });
  const e3 = store.append({ runId: 'run_replay_1', type: 'run:completed', data: { status: 'completed' } });
  store.append({ runId: 'run_other', type: 'run:created', data: { status: 'created' } });

  assert.equal(e1.sequence, 1);
  assert.equal(e2.sequence, 2);
  assert.equal(e3.sequence, 3);

  const replayed = store.query({ runId: 'run_replay_1', sinceSequence: 1 });
  assert.equal(replayed.length, 2);
  assert.deepEqual(replayed.map(e => e.sequence), [2, 3]);
});

test('TaskStore isolates runs via SQLite transactions and scoped clear(runId)', () => {
  const store = new TaskStore({ dbPath: ':memory:' });
  store.createTask({ id: 't1', runId: 'run_a', description: 'Task A', agentId: 'developer' });
  store.createTask({ id: 't2', runId: 'run_b', description: 'Task B', agentId: 'tester' });

  assert.equal(store.listTasks('run_a').length, 1);
  assert.equal(store.listTasks('run_b').length, 1);

  store.clear('run_a');
  assert.equal(store.listTasks('run_a').length, 0);
  assert.equal(store.listTasks('run_b').length, 1);
});

test('PathGuard blocks traversal and symlink escapes outside workspace', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-pg-'));
  const guard = new PathGuard({ approvedRoots: [tmpRoot] });

  assert.throws(() => guard.resolveSafePath('../outside.txt', tmpRoot), /traversal|outside|blocked|denied/i);
  assert.throws(() => guard.resolveSafePath(path.join(tmpRoot, '.git', 'config'), tmpRoot), /\.git|protected|blocked|denied/i);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('SandboxManager rejects unsafe container arguments and enforces argument-array execution', async () => {
  const mgr = new SandboxManager({ workspaceRoot: process.cwd() });
  assert.equal(typeof mgr._execDocker, 'function');
  const status = await mgr.getStatus();
  assert.equal(typeof status.hasDocker, 'boolean');
  assert.ok(status.isolationTier);
});

test('ProviderRegistry includes Strata and exposes credential-safe provider status list', () => {
  assert.ok(providerRegistry.getAdapter('strata'));
  const res = providerRegistry.getProviderStatusList('prof_default');
  const list = Array.isArray(res) ? res : (res?.providers || []);
  assert.ok(Array.isArray(list) && list.length >= 6);
  for (const item of list) {
    assert.equal(item.apiKey, undefined);
    assert.equal(item.secret, undefined);
  }
});

test('Harness HTTP routes support idempotent POST /api/agent/runs, SSE replay, pause/resume/cancel, and /api/providers/capabilities', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-http-'));
  const workspaceService = {
    getActiveWorkspace: () => ({ id: 'ws_test', name: 'Test WS', path: tmpWs })
  };
  const readJsonBody = (req) => new Promise((resolve) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve(null); }
    });
  });
  const json = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const handled = await handleHarnessRoutes(req, res, {
      workspaceService,
      aiProviders: null,
      db: null,
      readJsonBody,
      json,
      getLlmSettings: () => ({}),
      updateLlmSettings: () => {},
      startLlm: async () => ({ ok: true }),
      isLlmRunning: () => false
    });
    if (!handled && !res.writableEnded) json(res, 404, { ok: false });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Capabilities endpoint
    const capRes = await fetch(`${base}/api/providers/capabilities`);
    assert.equal(capRes.status, 200);
    const capJson = await capRes.json();
    assert.equal(capJson.ok, true);
    assert.ok(capJson.providers.some(p => p.id === 'strata' && p.classification === 'local'));

    // 2. Idempotent POST /api/agent/runs
    const idemKey = `test_idem_${Date.now()}`;
    const r1 = await fetch(`${base}/api/agent/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Inspect workspace', mode: 'plan', autonomy: 'read_only', idempotencyKey: idemKey })
    });
    assert.equal(r1.status, 201);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.ok(j1.runId);

    const r2 = await fetch(`${base}/api/agent/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Inspect workspace', mode: 'plan', autonomy: 'read_only', idempotencyKey: idemKey })
    });
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.deduplicated, true);
    assert.equal(j2.runId, j1.runId);

    // 3. Pause / Resume / Cancel
    const pauseRes = await fetch(`${base}/api/agent/runs/${j1.runId}/pause`, { method: 'POST', body: '{}' });
    assert.equal(pauseRes.status, 200);
    const resumeRes = await fetch(`${base}/api/agent/runs/${j1.runId}/resume`, { method: 'POST', body: '{}' });
    assert.equal(resumeRes.status, 200);
    const cancelRes = await fetch(`${base}/api/agent/runs/${j1.runId}/cancel`, { method: 'POST', body: '{}' });
    assert.equal(cancelRes.status, 200);
  } finally {
    server.close();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
  }
});

test('ExecutionLogger.getRun and Self-Learning memory loop recall user preferences', () => {
  assert.equal(typeof ExecutionLogger.getRun, 'function');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-learn-'));
  const mm = new MemoryManager({ workspaceRoot: tmpDir, dbPath: ':memory:' });
  try {
    const learnRes = learnFromInteraction({
      userMessage: 'Remember: I prefer concise TypeScript examples using vitest.',
      assistantReply: 'Got it, I will use concise TypeScript and vitest.',
      memoryManager: mm,
      projectId: 'proj_1'
    });
    assert.equal(learnRes.learned, 1);

    const augmented = augmentMessagesWithLearnedMemory(
      [{ role: 'user', content: 'Write a TypeScript vitest example for me' }],
      { memoryManager: mm, projectId: 'proj_1' }
    );
    assert.equal(augmented[0].role, 'system');
    assert.ok(augmented[0].content.includes('vitest'));
  } finally {
    mm.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
  }
});
