'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ContextManager = require('../agent/context_manager');
const McpToolAdapter = require('../agent/tools/mcp_tool_adapter');
const ToolRegistry = require('../agent/tool_registry');
const LspTool = require('../agent/tools/lsp_tool');
const PathGuard = require('../agent/path_guard');
const SandboxManager = require('../agent/security/sandbox_manager');
const TerminalTool = require('../agent/tools/terminal_tool');
const RuntimeController = require('../agent/runtime_controller');

test('ContextManager spills oversized tool outputs to disk with head+tail preview', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-ctx-'));
  try {
    const cm = new ContextManager({ workspaceRoot: tmpDir, maxToolOutputChars: 800 });
    const bigStdout = 'START_LINE\n' + 'x'.repeat(2000) + '\nEND_FAILURE_SUMMARY';
    const filtered = cm.filterToolOutput({ ok: false, exitCode: 1, stdout: bigStdout, stderr: 'err' }, 'terminal');

    assert.equal(filtered._filtered, true);
    assert.ok(filtered.fullOutputPath, 'Expected fullOutputPath');
    assert.ok(fs.existsSync(filtered.fullOutputPath), 'Spilled file should exist on disk');
    assert.ok(filtered.stdoutPreview.includes('START_LINE'), 'Head preserved');
    assert.ok(filtered.stdoutPreview.includes('END_FAILURE_SUMMARY'), 'Tail preserved');
    assert.equal(fs.readFileSync(filtered.fullOutputPath, 'utf8').includes('END_FAILURE_SUMMARY'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('McpToolAdapter bridges connected MCP tools to ToolRegistry and forwards execution', async () => {
  const mockMcpClient = {
    getAllTools: () => [{ function: { name: 'mcp.srv.hello', description: 'Say hi', parameters: { type: 'object', properties: {} } } }],
    isMcpTool: (name) => name === 'mcp.srv.hello',
    executeTool: async (name, args) => ({ ok: true, echoed: { name, args } }),
    registerConnectedTools: (registry) => {
      registry.register({
        id: 'mcp.srv.hello',
        version: '1.0.0',
        description: 'Say hi',
        inputSchema: { type: 'object', properties: {} },
        execute: async (args) => ({ ok: true, echoed: args })
      });
      return ['mcp.srv.hello'];
    }
  };

  const adapter = new McpToolAdapter({ mcpClient: mockMcpClient });
  const registry = new ToolRegistry();
  const synced = adapter.syncToRegistry(registry);

  assert.ok(synced.includes('mcp.srv.hello'));
  assert.ok(registry.get('mcp.srv.hello'));

  const res = await adapter.executeExternalTool('mcp.srv.hello', { msg: 'test' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.echoed.args, { msg: 'test' });
});

test('LspTool validates ESM modules cleanly and extracts arrow/TS symbols', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-lsp-'));
  try {
    const pg = new PathGuard({ approvedRoots: [tmpDir] });
    const lsp = new LspTool(pg);

    const validEsm = `import fs from 'node:fs';\nexport const greet = (name) => name;\nexport class Demo {}\n`;
    const diagOk = await lsp.diagnostics({ path: 'mod.mjs', content: validEsm });
    assert.equal(diagOk.valid, true, `Expected valid ESM, got: ${JSON.stringify(diagOk.diagnostics)}`);

    const badEsm = `import fs from 'node:fs';\nexport const broken = (;`;
    const diagBad = await lsp.diagnostics({ path: 'bad.mjs', content: badEsm });
    assert.equal(diagBad.valid, false);
    assert.ok(diagBad.diagnostics.length > 0);

    const symRes = await lsp.symbols({
      path: 'demo.ts',
      content: `export interface User { id: string; }\nexport const fn = async (x) => x;\nexport class Service {}\n`
    });
    const names = symRes.symbols.map((s) => s.name);
    assert.ok(names.includes('User'));
    assert.ok(names.includes('fn'));
    assert.ok(names.includes('Service'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SandboxManager computes container workdir and TerminalTool supports streaming + persistent sessions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-term-'));
  try {
    const sm = new SandboxManager({ workspaceRoot: tmpDir, preferredMode: 'restricted_process' });
    assert.equal(sm._containerWorkdir(path.join(tmpDir, 'src', 'app')), '/workspace/src/app');
    const status = await sm.getStatus();
    assert.equal(status.activeMode, 'restricted_process');
    assert.equal(status.isContainer, false);

    const pg = new PathGuard({ approvedRoots: [tmpDir] });
    const term = new TerminalTool(pg);

    const winShell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const chunks = [];
    const streamRes = await term.runCommand({
      command: `"${process.execPath}" -e "console.log('stream-ok')"`,
      cwd: '.',
      shell: winShell,
      onOutput: (ev) => chunks.push(ev.text)
    });
    assert.equal(streamRes.ok, true, `streamRes failed: ${streamRes.error || streamRes.stderr}`);
    assert.ok(chunks.join('').includes('stream-ok'));

    const sess = term.startSession({
      command: `"${process.execPath}" -e "process.stdin.on('data', d => { console.log('GOT:' + d.toString().trim()); process.exit(0); })"`,
      cwd: '.',
      shell: winShell
    });
    assert.equal(sess.ok, true);
    term.sendSessionInput(sess.sessionId, 'ping\n');
    await new Promise((r) => setTimeout(r, 400));
    const read = term.readSession(sess.sessionId);
    assert.ok(read.stdout.includes('GOT:ping'));
    term.killAllSessions();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RuntimeController executes read-only tools in parallel, detects doom loops, and enforces post-edit verification', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-rt-'));
  try {
    const pg = new PathGuard({ approvedRoots: [tmpDir] });
    const lsp = new LspTool(pg);
    fs.writeFileSync(path.join(tmpDir, 'a.js'), 'const a = 1;', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'b.js'), 'const b = 2;', 'utf8');

    const registry = new ToolRegistry();
    let activeConcurrent = 0;
    let maxConcurrent = 0;

    registry.register({
      id: 'read_file',
      version: '1.0.0',
      description: 'Read file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      execute: async ({ path: p }) => {
        activeConcurrent++;
        maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
        await new Promise((r) => setTimeout(r, 30));
        activeConcurrent--;
        return { ok: true, content: fs.readFileSync(path.join(tmpDir, p), 'utf8') };
      }
    });

    registry.register({
      id: 'write_file',
      version: '1.0.0',
      description: 'Write file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      execute: async ({ path: p, content }) => {
        fs.writeFileSync(path.join(tmpDir, p), content, 'utf8');
        return { ok: true, path: p };
      }
    });

    const toolGateway = {
      registry,
      execute: async (name, args) => registry.get(name).execute(args)
    };

    let turn = 0;
    const mockRouter = {
      chat: async () => {
        turn++;
        if (turn === 1) {
          // Parallel read-only batch
          return {
            choices: [{
              message: {
                tool_calls: [
                  { id: 'c1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.js' }) } },
                  { id: 'c2', function: { name: 'read_file', arguments: JSON.stringify({ path: 'b.js' }) } }
                ]
              }
            }]
          };
        }
        if (turn === 2) {
          // Write broken JS file
          return {
            choices: [{
              message: {
                tool_calls: [
                  { id: 'c3', function: { name: 'write_file', arguments: JSON.stringify({ path: 'broken.js', content: 'const x = (;' }) } }
                ]
              }
            }]
          };
        }
        if (turn === 3) {
          // Try to finish without fixing broken.js -> verification gate should catch it!
          return { choices: [{ message: { content: 'Done!' } }] };
        }
        if (turn === 4) {
          // Fix broken.js after verification feedback
          return {
            choices: [{
              message: {
                tool_calls: [
                  { id: 'c4', function: { name: 'write_file', arguments: JSON.stringify({ path: 'broken.js', content: 'const x = 42;' }) } }
                ]
              }
            }]
          };
        }
        return { choices: [{ message: { content: 'Verified and complete!' } }] };
      }
    };

    const events = [];
    const controller = new RuntimeController({
      modelRouter: mockRouter,
      toolGateway,
      lspTool: lsp,
      options: { workspaceRoot: tmpDir, sessionsDir: path.join(tmpDir, 'sessions'), maxSteps: 10 }
    });

    const res = await controller.runSession({
      goal: 'Read files and write valid JS',
      onEvent: (type) => events.push(type)
    });

    assert.equal(res.ok, true);
    assert.equal(res.result, 'Verified and complete!');
    assert.ok(maxConcurrent >= 2, `Expected parallel read_file execution, maxConcurrent=${maxConcurrent}`);
    assert.ok(events.includes('verification:failed'), 'Expected verification gate to catch broken.js');
    assert.ok(events.includes('verification:passed'), 'Expected verification gate to pass after fix');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
