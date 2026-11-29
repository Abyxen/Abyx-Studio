'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { detectIfMoe, readGgufMoeMetadata } = require('../agent/moe_detector');
const StrataAdapter = require('../providers/strata_adapter');
const ModelRouter = require('../agent/model_router');

function buildSyntheticGguf(kvEntries) {
  const chunks = [];
  const magic = Buffer.from('GGUF', 'latin1');
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(3, 0);
  const tensorCount = Buffer.alloc(8);
  tensorCount.writeBigUInt64LE(0n, 0);
  const kvCount = Buffer.alloc(8);
  kvCount.writeBigUInt64LE(BigInt(kvEntries.length), 0);
  chunks.push(magic, ver, tensorCount, kvCount);

  const writeString = (str) => {
    const b = Buffer.from(str, 'utf8');
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(b.length), 0);
    chunks.push(len, b);
  };

  for (const entry of kvEntries) {
    writeString(entry.key);
    const typeBuf = Buffer.alloc(4);
    if (entry.type === 'string') {
      typeBuf.writeUInt32LE(8, 0);
      chunks.push(typeBuf);
      writeString(entry.value);
    } else if (entry.type === 'uint32') {
      typeBuf.writeUInt32LE(4, 0);
      const valBuf = Buffer.alloc(4);
      valBuf.writeUInt32LE(entry.value, 0);
      chunks.push(typeBuf, valBuf);
    }
  }
  return Buffer.concat(chunks);
}

test('detectIfMoe inspects GGUF binary headers for architecture and expert_count', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abyx-gguf-'));
  try {
    const moeArchPath = path.join(tmpDir, 'custom_model_a.gguf');
    fs.writeFileSync(moeArchPath, buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'inkling2_loop' }
    ]));
    const resArch = detectIfMoe({ path: moeArchPath, model: 'custom_model_a' });
    assert.equal(resArch.isMoe, true);
    assert.equal(resArch.targetBackend, 'strata');
    assert.equal(resArch.reason, 'gguf_architecture');

    const moeExpertPath = path.join(tmpDir, 'custom_model_b.gguf');
    fs.writeFileSync(moeExpertPath, buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'llama.expert_count', type: 'uint32', value: 8 },
      { key: 'llama.expert_used_count', type: 'uint32', value: 2 }
    ]));
    const metaB = readGgufMoeMetadata(moeExpertPath);
    assert.equal(metaB.expertCount, 8);
    assert.equal(metaB.expertUsedCount, 2);
    const resExpert = detectIfMoe({ path: moeExpertPath, model: 'custom_model_b' });
    assert.equal(resExpert.isMoe, true);
    assert.equal(resExpert.targetBackend, 'strata');
    assert.equal(resExpert.reason, 'gguf_expert_count');

    const densePath = path.join(tmpDir, 'dense_model.gguf');
    fs.writeFileSync(densePath, buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' }
    ]));
    const resDense = detectIfMoe({ path: densePath, model: 'dense_model' });
    assert.equal(resDense.isMoe, false);
    assert.equal(resDense.targetBackend, 'llama');
    assert.equal(resDense.reason, 'gguf_dense');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('detectIfMoe falls back to model ID/path pattern matching and defaults to dense', () => {
  for (const name of ['inkling-2-mini', 'Mixtral-8x7B-Instruct', 'Qwen2-MoE-14B', 'deepseek-v3', 'dbrx-instruct']) {
    const r = detectIfMoe(name);
    assert.equal(r.isMoe, true, `Expected MoE for ${name}`);
    assert.equal(r.targetBackend, 'strata');
  }
  for (const name of ['Llama-3.1-8B-Instruct', 'Mistral-7B-v0.3', 'Gemma-2-9B', 'AbyxV2 9B.gguf']) {
    const r = detectIfMoe(name);
    assert.equal(r.isMoe, false, `Expected Dense for ${name}`);
    assert.equal(r.targetBackend, 'llama');
  }
});

test('StrataAdapter supports readiness checks, non-streaming chat, SSE streaming, and graceful offline error', async () => {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'inkling-2-mini' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ delta: { content: 'Hello ' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ delta: { content: 'MoE!' }, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            model: parsed.model,
            choices: [{ message: { role: 'assistant', content: 'Non-stream MoE' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
          }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const adapter = new StrataAdapter({ baseUrl: `http://127.0.0.1:${port}/v1` });
    const launchCmd = adapter.buildLaunchCommand('C:\\models\\moe.gguf', 8080);
    assert.ok(launchCmd.includes('strata launch --model-path "C:\\models\\moe.gguf"'));
    assert.ok(launchCmd.includes('--no-tui --yes --restart --no-api-key --port 8080'));

    const conn = await adapter.testConnection();
    assert.equal(conn.ok, true);
    assert.equal(conn.model, 'inkling-2-mini');

    const nonStream = await adapter.chat({ model: 'inkling-2-mini', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(nonStream.content, 'Non-stream MoE');

    const tokens = [];
    const streamed = await adapter.streamChat({
      model: 'inkling-2-mini',
      messages: [{ role: 'user', content: 'hi' }],
      onChunk: (t) => tokens.push(t)
    });
    assert.equal(streamed.content, 'Hello MoE!');
    assert.deepEqual(tokens, ['Hello ', 'MoE!']);

    const offlineAdapter = new StrataAdapter({ baseUrl: 'http://127.0.0.1:59991/v1' });
    const offlineCheck = await offlineAdapter.ensureServerRunning({ modelPath: 'C:\\models\\moe.gguf', autoStart: false });
    assert.equal(offlineCheck.ok, false);
    assert.ok(offlineCheck.error.includes('strata launch'));
  } finally {
    server.close();
  }
});

test('ModelRouter dynamically dispatches MoE models to Strata and Dense models to Llama', async () => {
  const strataServer = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'Mixtral-8x7B' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'Mixtral-8x7B',
        choices: [{ message: { role: 'assistant', content: 'from-strata' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
      }));
    }
  });

  const llamaServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'Llama-3.1-8B',
        choices: [{ message: { role: 'assistant', content: 'from-llama' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
      }));
    }
  });

  await Promise.all([
    new Promise((r) => strataServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => llamaServer.listen(0, '127.0.0.1', r))
  ]);

  try {
    const router = new ModelRouter({
      strataBaseUrl: `http://127.0.0.1:${strataServer.address().port}/v1`,
      localBaseUrl: `http://127.0.0.1:${llamaServer.address().port}`
    });

    const moeRes = await router.chat({
      model: 'Mixtral-8x7B',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(moeRes.targetBackend, 'strata');
    assert.equal(moeRes.isMoe, true);
    assert.equal(moeRes.engineLabel, '[Engine: Strata (MoE Offload)]');
    assert.equal(moeRes.choices[0].message.content, 'from-strata');

    const denseRes = await router.chat({
      model: 'Llama-3.1-8B',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(denseRes.targetBackend, 'llama');
    assert.equal(denseRes.isMoe, false);
    assert.equal(denseRes.engineLabel, '[Engine: Llama (Dense VRAM)]');
    assert.equal(denseRes.choices[0].message.content, 'from-llama');
  } finally {
    strataServer.close();
    llamaServer.close();
  }
});
