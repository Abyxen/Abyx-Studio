'use strict';

/**
 * ABYX AI Providers — Strata Engine Adapter (MoE Offload)
 *
 * Optimized for Mixture-of-Experts (MoE) models: pages idle experts to system RAM
 * while keeping active attention layers and loop operations in GPU VRAM.
 * Exposes OpenAI-compatible HTTP API on http://127.0.0.1:8080/v1.
 */

const { spawn } = require('node:child_process');
const BaseProviderAdapter = require('./base_adapter');

class StrataAdapter extends BaseProviderAdapter {
  constructor(options = {}) {
    const baseUrl = (options.baseUrl || process.env.STRATA_BASE_URL || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
    super({
      id: 'strata',
      name: 'Strata (MoE Offload)',
      type: 'local',
      defaultBaseUrl: baseUrl,
      requiresApiKey: false,
      defaultContextWindow: options.defaultContextWindow || 32768
    });
    this.port = options.port || 8080;
    this.strataBin = options.strataBin || process.env.STRATA_BIN || 'strata';
    this.childProcess = null;
  }

  normalizeModelId(model) {
    if (!model || typeof model !== 'string') return model;
    const base = model.split(/[\\/]/).pop() || model;
    return base.toLowerCase().endsWith('.gguf')
      ? base.slice(0, -5).toLowerCase()
      : base;
  }

  buildLaunchCommand(modelPath, port = this.port, opts = {}) {
    const safePath = modelPath ? `"${modelPath}"` : '"<path-to-model>"';
    const extra = [];
    if (opts.contextSize) extra.push(`--context ${opts.contextSize}`);
    if (opts.kvFormat) extra.push(`--kv ${opts.kvFormat}`);
    if (opts.parallel) extra.push(`--parallel ${opts.parallel}`);
    if (opts.vision) extra.push(`--vision ${opts.vision}`);
    if (opts.mtp !== undefined) extra.push(`--mtp ${opts.mtp ? 'on' : 'off'}`);
    if (opts.tune) extra.push(`--tune ${opts.tune}`);
    if (opts.restart) extra.push('--restart');
    if (opts.yes) extra.push('--yes');
    const suffix = extra.length ? ` ${extra.join(' ')}` : '';
    return `${this.strataBin} launch --model-path ${safePath} --port ${port} --no-tui${suffix}`;
  }

  async testConnection({ baseUrl, signal } = {}) {
    const endpoint = (baseUrl || this.defaultBaseUrl).replace(/\/+$/, '');
    const start = Date.now();
    try {
      const res = await fetch(`${endpoint}/models`, {
        method: 'GET',
        signal: signal || AbortSignal.timeout(4000)
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return { ok: false, latencyMs, error: `Strata HTTP ${res.status}`, statusCode: res.status };
      }
      const data = await res.json().catch(() => ({}));
      const firstModel = data.data?.[0]?.id || null;
      return { ok: true, latencyMs, model: firstModel, models: data.data || [] };
    } catch (err) {
      const formatted = this.formatError(err);
      return { ok: false, latencyMs: Date.now() - start, error: formatted.actionable };
    }
  }

  async listModels({ baseUrl, signal } = {}) {
    const check = await this.testConnection({ baseUrl, signal });
    if (!check.ok) return [];
    return (check.models || []).map((m) => ({
      id: m.id,
      name: m.id,
      contextWindow: this.defaultContextWindow,
      capabilities: { tools: true, vision: false, reasoning: true, streaming: true }
    }));
  }

  async ensureServerRunning({ modelPath = null, baseUrl, autoStart = false, waitMs = 120000, contextSize = 65536, kvFormat = 'k8v4', parallel = 1, vision = 'off', mtp = true, tune = 'quick' } = {}) {
    const check = await this.testConnection({ baseUrl });
    if (check.ok) {
      return { ok: true, alreadyRunning: true, model: check.model };
    }

    const launchOpts = { contextSize, kvFormat, parallel, vision, mtp, tune, restart: true, yes: true };
    const launchCommand = this.buildLaunchCommand(modelPath, this.port, launchOpts);
    if (!autoStart || !modelPath) {
      return {
        ok: false,
        launchCommand,
        error: `Strata MoE server is offline at ${baseUrl || this.defaultBaseUrl}. Start it with: ${launchCommand}`
      };
    }

    try {
      let exitedEarly = false;
      let exitCode = null;
      if (process.platform === 'win32') {
        const quotedCmd = this.buildLaunchCommand(modelPath, this.port, launchOpts);
        this.childProcess = spawn(quotedCmd, [], {
          shell: true,
          windowsHide: true,
          stdio: 'ignore'
        });
      } else {
        this.childProcess = spawn(this.strataBin, [
          'launch', '--model-path', modelPath,
          '--context', String(contextSize),
          '--kv', String(kvFormat),
          '--parallel', String(parallel),
          '--vision', String(vision),
          '--mtp', mtp ? 'on' : 'off',
          '--tune', String(tune),
          '--port', String(this.port),
          '--no-tui', '--restart', '--yes'
        ], {
          detached: true,
          stdio: 'ignore'
        });
        this.childProcess.unref?.();
      }
      this.childProcess.once('exit', (code) => {
        exitedEarly = true;
        exitCode = code;
      });

      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const ready = await this.testConnection({ baseUrl });
        if (ready.ok) {
          return { ok: true, started: true, launchCommand, model: ready.model };
        }
        if (exitedEarly && exitCode !== 0) {
          break;
        }
      }
      return {
        ok: false,
        launchCommand,
        error: `Strata did not become ready within ${waitMs}ms. Launch command: ${launchCommand}`
      };
    } catch (err) {
      return {
        ok: false,
        launchCommand,
        error: `Failed to launch Strata (${err.message}). Run manually: ${launchCommand}`
      };
    }
  }

  async chat({
    model,
    messages = [],
    temperature = 0.7,
    maxTokens = 2048,
    seed,
    tools = null,
    baseUrl,
    signal,
    onChunk
  } = {}) {
    if (typeof onChunk === 'function') {
      return this.streamChat({ model, messages, temperature, maxTokens, seed, tools, baseUrl, signal, onChunk });
    }

    const endpoint = (baseUrl || this.defaultBaseUrl).replace(/\/+$/, '');
    const payload = {
      model: this.normalizeModelId(model),
      messages: this.normalizeMessages(messages),
      temperature,
      max_tokens: maxTokens,
      stream: false
    };
    if (seed !== undefined && seed !== -1) payload.seed = seed;
    if (Array.isArray(tools) && tools.length > 0) payload.tools = tools;

    const res = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Strata HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }

    const parsed = await res.json();
    const choice = parsed.choices?.[0] || {};
    const message = choice.message || {};

    return {
      content: (message.content || '').trim(),
      text: (message.content || '').trim(),
      reasoning: (message.reasoning_content || '').trim(),
      tool_calls: message.tool_calls || [],
      model: parsed.model || model,
      finishReason: choice.finish_reason || 'stop',
      usage: parsed.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      timings: parsed.timings || null
    };
  }

  async streamChat({
    model,
    messages = [],
    temperature = 0.7,
    maxTokens = 2048,
    seed,
    tools = null,
    baseUrl,
    signal,
    onChunk,
    onReasoning,
    onFinish
  } = {}) {
    const endpoint = (baseUrl || this.defaultBaseUrl).replace(/\/+$/, '');
    const payload = {
      model: this.normalizeModelId(model),
      messages: this.normalizeMessages(messages),
      temperature,
      max_tokens: maxTokens,
      stream: true
    };
    if (seed !== undefined && seed !== -1) payload.seed = seed;
    if (Array.isArray(tools) && tools.length > 0) payload.tools = tools;

    const res = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Strata stream HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }

    const reader = res.body?.getReader();
    if (!reader) {
      throw new Error('Strata response body is not readable for streaming');
    }

    const decoder = new TextDecoder();
    let sseBuffer = '';
    let fullContent = '';
    let fullReasoning = '';
    const toolCallMap = new Map();
    let finishReason = 'stop';
    let responseModel = model;
    let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let timings = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;
        try {
          const evt = JSON.parse(dataStr);
          if (evt.model) responseModel = evt.model;
          if (evt.usage) usage = evt.usage;
          if (evt.timings) timings = evt.timings;
          const ch = evt.choices?.[0];
          if (!ch) continue;
          if (ch.finish_reason) finishReason = ch.finish_reason;
          const delta = ch.delta || {};
          if (delta.content) {
            fullContent += delta.content;
            if (typeof onChunk === 'function') {
              try { onChunk(delta.content, { type: 'content' }); } catch (_) {}
            }
          }
          if (delta.reasoning_content) {
            fullReasoning += delta.reasoning_content;
            if (typeof onReasoning === 'function') {
              try { onReasoning(delta.reasoning_content); } catch (_) {}
            }
            if (typeof onChunk === 'function') {
              try { onChunk('', { type: 'reasoning', reasoning: delta.reasoning_content }); } catch (_) {}
            }
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const prev = toolCallMap.get(idx) || { id: tc.id || `call_${idx}`, type: 'function', function: { name: '', arguments: '' } };
              if (tc.id) prev.id = tc.id;
              if (tc.function?.name) prev.function.name += tc.function.name;
              if (tc.function?.arguments) prev.function.arguments += tc.function.arguments;
              toolCallMap.set(idx, prev);
            }
          }
        } catch (_) {}
      }
    }

    const toolCalls = Array.from(toolCallMap.entries()).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    const result = {
      content: fullContent.trim(),
      text: fullContent.trim(),
      reasoning: fullReasoning.trim(),
      tool_calls: toolCalls,
      model: responseModel,
      finishReason,
      usage,
      timings
    };

    if (typeof onFinish === 'function') {
      try { onFinish(result); } catch (_) {}
    }

    return result;
  }
}

module.exports = StrataAdapter;
