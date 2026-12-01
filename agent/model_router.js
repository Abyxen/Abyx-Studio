'use strict';

/**
 * ABYX Model Router & Real Inference Bridge
 * Direct OpenAI-compatible bridge to local llama-server (127.0.0.1:10086)
 * with thinking model reasoning extraction, cloud fallback, and full hardware/inference parameter controls.
 */

const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const { exec } = require('node:child_process');
const credentialStore = require('../security/credential_store');
const providerRegistry = require('../providers/registry');
const { detectIfMoe } = require('./moe_detector');
const StrataAdapter = require('../providers/strata_adapter');

/**
 * InferenceQueue - Hardware-Aware Serialized Execution Queue
 * Serializes local GPU requests to prevent VRAM thrashing and CUDA context thrashing,
 * while permitting parallel CPU tool executions.
 */
class InferenceQueue {
  constructor(concurrency = 1) {
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this.active = 0;
    this.queue = [];
  }

  setConcurrency(c) {
    this.concurrency = Math.max(1, Number(c) || 1);
    this._drain();
  }

  async run(taskFn, signal = null) {
    if (signal?.aborted) {
      throw new Error('Inference request aborted before execution');
    }

    return new Promise((resolve, reject) => {
      const item = {
        taskFn,
        resolve,
        reject,
        signal,
        enqueuedAt: Date.now(),
        abortHandler: null
      };

      if (signal) {
        item.abortHandler = () => {
          const idx = this.queue.indexOf(item);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            signal.removeEventListener('abort', item.abortHandler);
            reject(new Error('Inference request cancelled in queue'));
          }
        };
        signal.addEventListener('abort', item.abortHandler, { once: true });
      }

      this.queue.push(item);
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      if (item.signal?.aborted) {
        item.signal.removeEventListener('abort', item.abortHandler);
        item.reject(new Error('Inference request cancelled in queue'));
        continue;
      }

      this.active++;
      item.taskFn()
        .then(res => {
          item.signal?.removeEventListener('abort', item.abortHandler);
          this.active--;
          item.resolve(res);
          this._drain();
        })
        .catch(err => {
          item.signal?.removeEventListener('abort', item.abortHandler);
          this.active--;
          item.reject(err);
          this._drain();
        });
    }
  }

  getStats() {
    return {
      concurrency: this.concurrency,
      activeRequests: this.active,
      queuedRequests: this.queue.length
    };
  }
}

class ModelRouter {
  constructor(options = {}) {
    this.localBaseUrl = options.localBaseUrl || 'http://127.0.0.1:10086';
    this.strataAdapter = options.strataAdapter || new StrataAdapter({ baseUrl: options.strataBaseUrl });
    this.defaultModel = options.defaultModel || 'AbyxV2 9B.gguf';
    this.timeoutMs = options.timeoutMs || 240000; // 4 min timeout for deep reasoning

    // Hardware-aware inference queues (1 serialized for local GPU, 4 for cloud)
    this.localQueue = new InferenceQueue(options.localConcurrency || 1);
    this.cloudQueue = new InferenceQueue(options.cloudConcurrency || 4);

    // Cumulative token and performance tracking
    this.tokenMetrics = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      callsCount: 0,
      totalDurationMs: 0
    };
    this._gpuMetricsCache = { data: null, timestamp: 0 };

    // Hardware and Inference Configuration Defaults (from Abyx harness settings)
    this.harnessSettings = {
      systemPrompt: 'You are Abyx AI, a powerful, precise, autonomous software engineering agent.',
      contextSize: 0, // 0 = model default (up to 256k / 262,144)
      temperature: 0.7,
      maxResponseTokens: 'auto', // 'auto' (2048-4096) or numeric
      seed: -1,
      performanceProfile: 'balanced', // 'potato', 'balanced', 'high', 'custom'
      textBackend: 'cuda', // 'cuda', 'vulkan', 'cpu'
      cpuThreads: 16,
      gpuLayers: 50, // 50 = all
      batchSize: 512,
      kvCache: 'q8_0', // 'q4_0', 'q8_0', 'f16'
      ropeFreqBase: 10000,
      ropeFreqScale: 1.0,
      ...options.harnessSettings
    };
  }

  /**
   * Update harness settings dynamically from frontend or profile
   */
  updateHarnessSettings(newSettings) {
    if (newSettings && typeof newSettings === 'object') {
      this.harnessSettings = {
        ...this.harnessSettings,
        ...newSettings
      };
    }
    return { ...this.harnessSettings };
  }

  /**
   * Get current harness settings
   */
  getHarnessSettings() {
    return { ...this.harnessSettings };
  }

  /**
   * Health check for local model endpoint
   */
  async checkHealth() {
    try {
      const url = new URL('/v1/models', this.localBaseUrl);
      const res = await new Promise((resolve, reject) => {
        const req = http.request(url, { method: 'GET', timeout: 3000 }, (r) => {
          let data = '';
          r.on('data', c => data += c);
          r.on('end', () => {
            try {
              resolve({ statusCode: r.statusCode, data: JSON.parse(data) });
            } catch (e) {
              resolve({ statusCode: r.statusCode, raw: data });
            }
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Health check timeout')); });
        req.end();
      });

      if (res.statusCode === 200 && res.data?.data) {
        const models = res.data.data;
        const active = models[0] || {};
        return {
          online: true,
          endpoint: this.localBaseUrl,
          model: active.id || this.defaultModel,
          ownedBy: active.owned_by || 'llamafile',
          modelsCount: models.length,
          harnessSettings: this.harnessSettings
        };
      }
      return { online: false, error: `HTTP ${res.statusCode}` };
    } catch (err) {
      return { online: false, error: err.message };
    }
  }

  /**
   * OpenAI / Ollama compatible chat completion interface
   */
  async chat(params = {}) {
    const res = await this.generateResponse(params);
    return {
      id: `chat_${Date.now()}`,
      model: res.model || params.model || 'AbyxV2',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: res.content || res.text || '',
            reasoning_content: res.reasoning || '',
            tool_calls: res.tool_calls || []
          },
          finish_reason: res.finishReason || 'stop'
        }
      ],
      usage: res.usage,
      durationMs: res.durationMs,
      provider: res.provider,
      targetBackend: res.targetBackend || 'llama',
      isMoe: Boolean(res.isMoe),
      engineLabel: res.engineLabel || '[Engine: Llama (Dense VRAM)]'
    };
  }

  /**
   * Unified generation method matching aiProviders contract
   * @param {object} params
   * @param {string} [params.model]
   * @param {Array} params.messages
   * @param {number} [params.temperature]
   * @param {number} [params.maxTokens]
   * @param {number} [params.seed]
   * @param {Array} [params.tools]
   * @param {string} [params.systemPrompt]
   * @param {object} [params.harnessOverrides]
   * @param {AbortSignal} [params.signal]
   * @param {function} [params.onChunk]
   */
  async generateResponse({
    model = 'auto',
    modelPath = null,
    architecture = null,
    messages = [],
    temperature,
    maxTokens,
    seed,
    tools = null,
    systemPrompt = null,
    harnessOverrides = null,
    profileId = 'prof_default',
    sessionId = null,
    signal = null,
    onChunk = null
  }) {
    const startMs = Date.now();
    const effectiveSettings = {
      ...this.harnessSettings,
      ...(harnessOverrides || {})
    };

    // Calculate effective max response tokens
    let effectiveMaxTokens = 2048;
    if (typeof maxTokens === 'number' && maxTokens > 0) {
      effectiveMaxTokens = maxTokens;
    } else if (effectiveSettings.maxResponseTokens === 'auto') {
      effectiveMaxTokens = 3072; // Generous budget so thinking models can finish reasoning + output
    } else if (typeof effectiveSettings.maxResponseTokens === 'number') {
      effectiveMaxTokens = effectiveSettings.maxResponseTokens;
    }

    // Effective temperature
    const effectiveTemp = typeof temperature === 'number'
      ? temperature
      : (typeof effectiveSettings.temperature === 'number' ? effectiveSettings.temperature : 0.7);

    // Effective seed
    const effectiveSeed = typeof seed === 'number' && seed !== -1
      ? seed
      : (effectiveSettings.seed !== -1 ? effectiveSettings.seed : undefined);

    // Build message list with system prompt
    const finalMessages = [];
    const sysContent = systemPrompt || effectiveSettings.systemPrompt;
    if (sysContent && (!messages.length || messages[0].role !== 'system')) {
      finalMessages.push({ role: 'system', content: sysContent });
    }
    for (const msg of messages) {
      finalMessages.push(msg);
    }

    const effectiveModel = model === 'auto' ? this.defaultModel : model;

    // Direct cloud / custom OpenAI-compatible routing when explicitly selected (e.g. custom/auto)
    if (typeof effectiveModel === 'string' && effectiveModel.startsWith('custom/')) {
      const reg = require('../providers/registry');
      const customEndpoint = reg.getCustomEndpointConfig(profileId);
      const customKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'custom') : '';
      if (!customEndpoint?.baseUrl) {
        throw new Error('Custom endpoint URL is not configured.');
      }
      const targetModel = effectiveModel.slice('custom/'.length) || 'auto';
      const cloudRes = await this._callOpenAICompatible({
        url: `${customEndpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        apiKey: customKey || '',
        model: targetModel,
        messages: finalMessages,
        temperature: effectiveTemp,
        maxTokens: effectiveMaxTokens,
        tools,
        provider: 'custom',
        signal
      });
      return {
        ...cloudRes,
        targetBackend: 'cloud',
        isMoe: false,
        engineLabel: `[Engine: Custom (${customEndpoint.baseUrl})]`,
        durationMs: Date.now() - startMs
      };
    }

    const requestedCloudProvider = this._getExplicitCloudProvider(effectiveModel);
    if (requestedCloudProvider) {
      const cloudResult = await this._callCloudFallback({
        model: effectiveModel,
        messages: finalMessages,
        temperature: effectiveTemp,
        maxTokens: effectiveMaxTokens,
        tools,
        profileId,
        signal
      });
      if (!cloudResult) {
        throw new Error(`The selected ${requestedCloudProvider} provider is not configured for agent tool execution.`);
      }
      return {
        ...cloudResult,
        provider: cloudResult.provider || requestedCloudProvider,
        targetBackend: 'cloud',
        isMoe: false,
        engineLabel: `[Engine: ${requestedCloudProvider}]`,
        durationMs: Date.now() - startMs
      };
    }

    const routing = detectIfMoe({ model: effectiveModel, path: modelPath, architecture });
    const targetBackend = routing.targetBackend;
    console.log(`[MODEL_ROUTER] ${routing.engineLabel} model="${effectiveModel}" (${routing.reason})`);

    if (targetBackend === 'strata') {
      try {
        const strataResult = await this._callStrataEndpoint({
          model: effectiveModel,
          modelPath,
          messages: finalMessages,
          temperature: effectiveTemp,
          maxTokens: effectiveMaxTokens,
          seed: effectiveSeed,
          tools,
          signal,
          onChunk
        });
        return {
          ...strataResult,
          provider: 'strata',
          targetBackend: 'strata',
          isMoe: true,
          engineLabel: routing.engineLabel,
          durationMs: Date.now() - startMs
        };
      } catch (strataErr) {
        console.warn(`[MODEL_ROUTER] Strata MoE endpoint failed (${strataErr.message}). Attempting cloud fallback.`);
        const cloudResult = await this._callCloudFallback({
          model,
          messages: finalMessages,
          temperature: effectiveTemp,
          maxTokens: effectiveMaxTokens,
          tools,
          profileId,
          signal
        });
        if (cloudResult) {
          return { ...cloudResult, targetBackend: 'cloud', isMoe: true, engineLabel: routing.engineLabel, durationMs: Date.now() - startMs };
        }
        throw new Error(`MoE inference failed: ${strataErr.message}`);
      }
    }

    // Dense model -> Local Llama Endpoint First
    try {
      const localResult = await this._callLocalEndpoint({
        model: effectiveModel,
        messages: finalMessages,
        temperature: effectiveTemp,
        maxTokens: effectiveMaxTokens,
        seed: effectiveSeed,
        tools,
        signal,
        onChunk
      });

      return {
        ...localResult,
        provider: 'local_llama_server',
        targetBackend: 'llama',
        isMoe: false,
        engineLabel: routing.engineLabel,
        durationMs: Date.now() - startMs
      };
    } catch (localErr) {
      console.warn(`[MODEL_ROUTER] Local endpoint failed (${localErr.message}). Attempting fallback.`);

      // Attempt Cloud Fallback
      const cloudResult = await this._callCloudFallback({
        model,
        messages: finalMessages,
        temperature: effectiveTemp,
        maxTokens: effectiveMaxTokens,
        tools,
        profileId,
        signal
      });

      if (cloudResult) {
        return {
          ...cloudResult,
          targetBackend: 'cloud',
          isMoe: false,
          engineLabel: routing.engineLabel,
          durationMs: Date.now() - startMs
        };
      }

      throw new Error(`Model inference failed: Local model offline (${localErr.message}) and no cloud credentials available.`);
    }
  }

  /**
   * Execute MoE chat completion on Strata engine via serialized hardware queue
   */
  async _callStrataEndpoint({ model, modelPath = null, messages, temperature, maxTokens, seed, tools, signal, onChunk }) {
    return this.localQueue.run(async () => {
      const readiness = await this.strataAdapter.ensureServerRunning({
        modelPath,
        autoStart: Boolean(modelPath)
      });
      if (!readiness.ok) {
        console.warn(`[MODEL_ROUTER] Strata offline. Start with: ${readiness.launchCommand}`);
        throw new Error(readiness.error);
      }
      return this.strataAdapter.chat({
        model,
        messages,
        temperature,
        maxTokens,
        seed,
        tools,
        signal,
        onChunk
      });
    }, signal);
  }

  /**
   * Execute chat completion on local llama-server via serialized hardware queue
   */
  async _callLocalEndpoint({ model, messages, temperature, maxTokens, seed, tools, signal, onChunk, stream }) {
    return this.localQueue.run(() => {
      const useStreaming = typeof onChunk === 'function' && stream !== false;
      const payload = {
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: useStreaming
      };

      if (seed !== undefined) {
        payload.seed = seed;
      }

      if (Array.isArray(tools) && tools.length > 0) {
        payload.tools = tools;
      }

      const payloadStr = JSON.stringify(payload);
      const url = new URL('/v1/chat/completions', this.localBaseUrl);

      return new Promise((resolve, reject) => {
        let aborted = false;
        const req = http.request(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payloadStr)
          },
          timeout: this.timeoutMs
        }, (res) => {
          if (useStreaming && res.statusCode === 200) {
            let sseBuffer = '';
            let fullContent = '';
            let fullReasoning = '';
            const toolCallMap = new Map();
            let finishReason = 'stop';
            let responseModel = model;
            let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
            let timings = null;

            res.on('data', (chunk) => {
              sseBuffer += chunk.toString();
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
                    try { onChunk(delta.content, { type: 'content' }); } catch (_) {}
                  }
                  if (delta.reasoning_content) {
                    fullReasoning += delta.reasoning_content;
                    try { onChunk('', { type: 'reasoning', reasoning: delta.reasoning_content }); } catch (_) {}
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
            });

            res.on('end', () => {
              if (aborted) return;
              const toolCalls = Array.from(toolCallMap.entries()).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
              let content = fullContent.trim();
              const reasoning = fullReasoning.trim();
              if (!content && reasoning) {
                const jsonMatch = reasoning.match(/```json\s*([\s\S]*?)\s*```/) || reasoning.match(/\{[\s\S]*\}/);
                content = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : reasoning;
              }
              this.tokenMetrics.promptTokens += (usage.prompt_tokens || 0);
              this.tokenMetrics.completionTokens += (usage.completion_tokens || 0);
              this.tokenMetrics.totalTokens += (usage.total_tokens || 0);
              this.tokenMetrics.callsCount += 1;
              resolve({ content, text: content, reasoning, tool_calls: toolCalls, model: responseModel, finishReason, usage, timings });
            });
            return;
          }

          let rawBody = '';
          res.on('data', chunk => {
            rawBody += chunk;
          });

          res.on('end', () => {
            if (aborted) return;
            if (res.statusCode !== 200) {
              return reject(new Error(`Local endpoint HTTP ${res.statusCode}: ${rawBody.slice(0, 300)}`));
            }

            try {
              const parsed = JSON.parse(rawBody);
              const choice = parsed.choices?.[0] || {};
              const message = choice.message || {};

              let content = (message.content || '').trim();
              const reasoning = (message.reasoning_content || '').trim();
              const toolCalls = message.tool_calls || [];

              // Thinking Model Accommodation:
              // If content is empty but reasoning is present, extract solution or JSON from reasoning
              if (!content && reasoning) {
                const jsonMatch = reasoning.match(/```json\s*([\s\S]*?)\s*```/) || reasoning.match(/\{[\s\S]*\}/);
                if (jsonMatch) {
                  content = jsonMatch[1] || jsonMatch[0];
                } else {
                  content = reasoning;
                }
              }

              const usage = parsed.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
              this.tokenMetrics.promptTokens += (usage.prompt_tokens || 0);
              this.tokenMetrics.completionTokens += (usage.completion_tokens || 0);
              this.tokenMetrics.totalTokens += (usage.total_tokens || 0);
              this.tokenMetrics.callsCount += 1;

              resolve({
                content,
                text: content,
                reasoning,
                tool_calls: toolCalls,
                model: parsed.model || model,
                finishReason: choice.finish_reason || 'stop',
                usage
              });
            } catch (err) {
              reject(new Error(`Failed to parse local model response: ${err.message}`));
            }
          });
        });

        req.on('error', (err) => {
          if (!aborted) reject(err);
        });

        req.on('timeout', () => {
          aborted = true;
          req.destroy();
          reject(new Error(`Local model request timed out after ${this.timeoutMs}ms`));
        });

        if (signal) {
          signal.addEventListener('abort', () => {
            aborted = true;
            req.destroy();
            reject(new Error('Inference aborted by client'));
          }, { once: true });
        }

        req.write(payloadStr);
        req.end();
      });
    }, signal);
  }

  /**
   * Fallback to configured cloud providers if available
   */
  async _callCloudFallback({ model, messages, temperature, maxTokens, tools = null, profileId, signal }) {
    const selectedProvider = this._getExplicitCloudProvider(model);
    if (selectedProvider && !['openai', 'gemini', 'anthropic', 'groq', 'openrouter', 'deepseek'].includes(selectedProvider)) {
      const aiProviders = require('../services/ai_providers');
      const resolved = aiProviders.resolveProvider(model);
      const baseUrl = resolved?.meta?.baseUrl;
      const apiKey = aiProviders.getEffectiveKey(resolved?.providerId, profileId);
      if (resolved && baseUrl && (apiKey || resolved.meta?.keyless || resolved.providerId === 'pollinations')) {
        const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
        return this._callOpenAICompatible({
          url: endpoint,
          apiKey: apiKey || resolved.meta?.anonymousKey || '',
          model: resolved.rawModel,
          messages,
          temperature,
          maxTokens,
          tools,
          provider: resolved.providerId,
          signal
        });
      }
    }
    if (selectedProvider === 'openai') {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'openai') : null;
      if (!apiKey) return null;
      return this._callOpenAICompatible({
        url: 'https://api.openai.com/v1/chat/completions',
        apiKey,
        model: model.startsWith('openai/') ? model.slice('openai/'.length) : model,
        messages,
        temperature,
        maxTokens,
        tools,
        provider: 'openai',
        signal
      });
    }
    if (selectedProvider === 'gemini') {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'gemini') : null;
      if (!apiKey) return null;
      const geminiConfig = providerRegistry.getAdapter('gemini');
      return this._callOpenAICompatible({
        url: `${(geminiConfig?.defaultBaseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '')}/chat/completions`,
        apiKey,
        model: model.startsWith('gemini/') ? model.slice('gemini/'.length) : model,
        messages,
        temperature,
        maxTokens,
        tools,
        provider: 'gemini',
        signal
      });
    }
    if (selectedProvider === 'anthropic') {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'anthropic') : null;
      if (!apiKey) return null;
      return this._callAnthropic({ model, messages, temperature, maxTokens, tools, apiKey, signal });
    }
    if (selectedProvider === 'groq') {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'groq') : null;
      if (!apiKey) return null;
      return this._callOpenAICompatible({ url: 'https://api.groq.com/openai/v1/chat/completions', apiKey, model: model.replace(/^groq\//, ''), messages, temperature, maxTokens, tools, provider: 'groq', signal });
    }
    if (selectedProvider === 'openrouter') {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'openrouter') : null;
      if (!apiKey) return null;
      return this._callOpenAICompatible({ url: 'https://openrouter.ai/api/v1/chat/completions', apiKey, model: model.replace(/^openrouter\//, ''), messages, temperature, maxTokens, tools, provider: 'openrouter', signal });
    }
    if (selectedProvider === 'deepseek') {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'deepseek') : null;
      if (!apiKey) return null;
      return this._callOpenAICompatible({ url: 'https://api.deepseek.com/chat/completions', apiKey, model: model.replace(/^deepseek\//, '') || 'deepseek-chat', messages, temperature, maxTokens, tools, provider: 'deepseek', signal });
    }

    // Check Custom Endpoint (e.g., FreeLLMAPI proxy)
    try {
      const reg = require('../providers/registry');
      const customEndpoint = reg.getCustomEndpointConfig(profileId);
      const customKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'custom') : null;
      if (customEndpoint?.baseUrl && customKey) {
        return await this._callOpenAICompatible({
          url: `${customEndpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`,
          apiKey: customKey,
          model: model && model.startsWith('custom/') ? model.slice(7) : 'auto',
          messages,
          temperature,
          maxTokens,
          tools,
          provider: 'custom',
          signal
        });
      }
    } catch (e) {
      console.warn('[MODEL_ROUTER] Custom endpoint fallback failed:', e.message);
    }

    // Check Groq
    const groqKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'groq') : null;
    if (groqKey) {
      try {
        return await this._callOpenAICompatible({
          url: 'https://api.groq.com/openai/v1/chat/completions',
          apiKey: groqKey,
          model: model.startsWith('groq/') ? model.replace('groq/', '') : 'llama-3.3-70b-versatile',
          messages,
          temperature,
          maxTokens,
          tools,
          provider: 'groq',
          signal
        });
      } catch (e) {
        console.warn('[MODEL_ROUTER] Groq fallback failed:', e.message);
      }
    }

    // Check OpenRouter
    const orKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'openrouter') : null;
    if (orKey) {
      try {
        return await this._callOpenAICompatible({
          url: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: orKey,
          model: model.startsWith('openrouter/') ? model.replace('openrouter/', '') : 'meta-llama/llama-3.3-70b-instruct:free',
          messages,
          temperature,
          maxTokens,
          tools,
          provider: 'openrouter',
          signal
        });
      } catch (e) {
        console.warn('[MODEL_ROUTER] OpenRouter fallback failed:', e.message);
      }
    }

    // Check DeepSeek
    const dsKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, 'deepseek') : null;
    if (dsKey) {
      try {
        return await this._callOpenAICompatible({
          url: 'https://api.deepseek.com/chat/completions',
          apiKey: dsKey,
          model: 'deepseek-chat',
          messages,
          temperature,
          maxTokens,
          tools,
          provider: 'deepseek',
          signal
        });
      } catch (e) {
        console.warn('[MODEL_ROUTER] DeepSeek fallback failed:', e.message);
      }
    }

    // Use configured first-party credentials when the local runtime is offline.
    for (const [provider, fallbackModel] of [['openai', 'gpt-4o-mini'], ['gemini', 'gemini-2.0-flash'], ['anthropic', 'claude-3-5-haiku-latest']]) {
      const apiKey = credentialStore.getSecret ? credentialStore.getSecret(profileId, provider) : null;
      if (!apiKey) continue;
      try {
        if (provider === 'anthropic') return await this._callAnthropic({ model: fallbackModel, messages, temperature, maxTokens, tools, apiKey, signal });
        const baseUrl = provider === 'gemini'
          ? `${(providerRegistry.getAdapter('gemini')?.defaultBaseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '')}/chat/completions`
          : 'https://api.openai.com/v1/chat/completions';
        return await this._callOpenAICompatible({ url: baseUrl, apiKey, model: fallbackModel, messages, temperature, maxTokens, tools, provider, signal });
      } catch (e) {
        console.warn(`[MODEL_ROUTER] ${provider} fallback failed:`, e.message);
      }
    }

    return null;
  }

  _getExplicitCloudProvider(model) {
    const name = String(model || '').toLowerCase();
    if (name.startsWith('openai/') || /^(gpt-|o1(?:-|$)|o3(?:-|$))/.test(name)) return 'openai';
    if (name.startsWith('anthropic/') || name.startsWith('claude-')) return 'anthropic';
    if (name.startsWith('gemini/') || name.startsWith('gemini-')) return 'gemini';
    if (name.startsWith('groq/')) return 'groq';
    if (name.startsWith('openrouter/')) return 'openrouter';
    if (name.startsWith('deepseek/')) return 'deepseek';
    const aiProviders = require('../services/ai_providers');
    const resolved = aiProviders.resolveProvider(model);
    if (resolved?.providerId && resolved.providerId !== 'openrouter') return resolved.providerId;
    return null;
  }

  async _callAnthropic({ model, messages, temperature, maxTokens, tools = null, apiKey, signal }) {
    const endpoint = `${providerRegistry.getAdapter('anthropic')?.defaultBaseUrl || 'https://api.anthropic.com/v1'}/messages`;
    let system = '';
    const anthropicMessages = [];
    const appendMessage = (role, content) => {
      const last = anthropicMessages[anthropicMessages.length - 1];
      const blocks = Array.isArray(content)
        ? content.flatMap((part) => {
          if (part?.type === 'text' && typeof part.text === 'string') return [{ type: 'text', text: part.text }];
          if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
            const imageUrl = part.image_url.url;
            const dataUrl = imageUrl.match(/^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=]+)$/i);
            if (dataUrl) return [{ type: 'image', source: { type: 'base64', media_type: dataUrl[1].toLowerCase(), data: dataUrl[2] } }];
            if (/^https:\/\//i.test(imageUrl)) return [{ type: 'image', source: { type: 'url', url: imageUrl } }];
          }
          return [];
        })
        : [{ type: 'text', text: String(content || '') }];
      if (last?.role === role) last.content.push(...blocks);
      else anthropicMessages.push({ role, content: blocks });
    };

    for (const message of messages || []) {
      if (message.role === 'system') {
        system += `${system ? '\n\n' : ''}${message.content || ''}`;
      } else if (message.role === 'tool') {
        appendMessage('user', [{
          type: 'tool_result',
          tool_use_id: message.tool_call_id,
          content: String(message.content || '')
        }]);
      } else if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        const content = [];
        if (message.content) content.push({ type: 'text', text: message.content });
        for (const call of message.tool_calls) {
          const fn = call.function || {};
          let input = {};
          try { input = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : (fn.arguments || {}); } catch (_) {}
          content.push({ type: 'tool_use', id: call.id, name: fn.name, input });
        }
        appendMessage('assistant', content);
      } else {
        appendMessage(message.role === 'assistant' ? 'assistant' : 'user', message.content || '');
      }
    }

    const payload = {
      model: String(model).replace(/^anthropic\//, ''),
      max_tokens: maxTokens,
      temperature,
      messages: anthropicMessages
    };
    if (system) payload.system = system;
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters
      }));
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': String(apiKey).trim(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload),
      signal: signal || AbortSignal.timeout(45000)
    });
    const responseText = await response.text();
    if (!response.ok) throw new Error(`Anthropic returned HTTP ${response.status}: ${responseText.slice(0, 200)}`);
    const data = JSON.parse(responseText);
    const content = (data.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
    const toolCalls = (data.content || []).filter((block) => block.type === 'tool_use').map((block) => ({
      id: block.id,
      type: 'function',
      function: { name: block.name, arguments: JSON.stringify(block.input || {}) }
    }));
    return {
      choices: [{ message: { role: 'assistant', content, tool_calls: toolCalls }, finish_reason: data.stop_reason || 'stop' }],
      content,
      text: content,
      tool_calls: toolCalls,
      model: data.model || model,
      provider: 'anthropic',
      usage: data.usage
    };
  }

  /**
   * Generic OpenAI-compatible HTTP/HTTPS caller with tool-calling support
   */
  async _callOpenAICompatible({ url, apiKey, model, messages, temperature, maxTokens, tools = null, provider, signal }) {
    const bodyObj = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false
    };
    if (Array.isArray(tools) && tools.length > 0) {
      bodyObj.tools = tools;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && String(apiKey).trim()) {
      headers['Authorization'] = `Bearer ${String(apiKey).trim()}`;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      signal: signal || AbortSignal.timeout(45000)
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`${provider} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const parsed = JSON.parse(text);
    const msg = parsed.choices?.[0]?.message || {};
    const content = msg.content || '';
    return {
      choices: parsed.choices || [{ message: { role: 'assistant', content, tool_calls: msg.tool_calls || [] } }],
      content,
      text: content,
      reasoning: msg.reasoning_content || '',
      tool_calls: msg.tool_calls || [],
      model: parsed.model || model,
      provider,
      usage: parsed.usage
    };
  }

  /**
   * Return inference queue depth and active requests
   */
  getQueueStatus() {
    return {
      local: this.localQueue.getStats(),
      cloud: this.cloudQueue.getStats()
    };
  }

  /**
   * Return cumulative token consumption
   */
  getTokenMetrics() {
    return { ...this.tokenMetrics };
  }

  /**
   * Profile host hardware and runtime resource consumption
   */
  async getHardwareMetrics() {
    const cpus = os.cpus() || [];
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const usedMemBytes = totalMemBytes - freeMemBytes;

    let gpuInfo = null;
    const now = Date.now();
    if (this._gpuMetricsCache.data && (now - this._gpuMetricsCache.timestamp < 3000)) {
      gpuInfo = this._gpuMetricsCache.data;
    } else {
      gpuInfo = await new Promise((resolve) => {
        exec('nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free,temperature.gpu,utilization.gpu --format=csv,noheader,nounits', { timeout: 2000 }, (err, stdout) => {
          if (err || !stdout) {
            return resolve({ available: false, name: 'N/A' });
          }
          const parts = stdout.trim().split(',').map(s => s.trim());
          if (parts.length >= 4) {
            const data = {
              available: true,
              name: parts[0],
              totalVramMb: Number(parts[1]),
              usedVramMb: Number(parts[2]),
              freeVramMb: Number(parts[3]),
              tempC: parts[4] ? Number(parts[4]) : null,
              utilizationPct: parts[5] ? Number(parts[5]) : null
            };
            this._gpuMetricsCache = { data, timestamp: Date.now() };
            return resolve(data);
          }
          resolve({ available: false, name: 'N/A' });
        });
      });
    }

    return {
      cpu: {
        model: cpus[0]?.model || 'Local Processor',
        cores: cpus.length,
        architecture: os.arch()
      },
      ram: {
        totalGb: Math.round((totalMemBytes / 1024 / 1024 / 1024) * 100) / 100,
        usedGb: Math.round((usedMemBytes / 1024 / 1024 / 1024) * 100) / 100,
        freeGb: Math.round((freeMemBytes / 1024 / 1024 / 1024) * 100) / 100
      },
      gpu: gpuInfo,
      queue: this.getQueueStatus(),
      tokens: this.getTokenMetrics()
    };
  }
}

module.exports = ModelRouter;
