/**
 * DSH Plugin: Model Provider Seam
 * Connects local neural models on RTX 5060 and the multi-tier cascading cloud failover router.
 */

const { SEAMS } = require('../seams');

const ModelPlugin = {
  name: 'dsh-provider-model',
  version: '1.2.0',
  category: 'Inference',
  description: 'Local GPU neural inference (Ollama) with resilient multi-tier cascading cloud failover.',

  apply(ctx) {
    const aiProviders = require('../../services/ai_providers');
    const { detectIfMoe } = require('../../agent/moe_detector');
    const StrataAdapter = require('../../providers/strata_adapter');
    const OLLAMA_BASE = process.env.OLLAMA_BASE || 'http://127.0.0.1:11434';
    const strataAdapter = new StrataAdapter();

    const modelService = {
      resolveEffectiveModel(requestedModel = 'auto') {
        return aiProviders.resolveEffectiveModel(requestedModel);
      },

      isBasicPrompt(text) {
        return aiProviders.isBasicPrompt(text);
      },

      getProviderTelemetry() {
        return aiProviders.getDailyUsageStats();
      },

      detectArchitecture(modelSpec) {
        return detectIfMoe(modelSpec);
      },

      async chat(payload) {
        const routing = detectIfMoe(payload);
        console.log(`${routing.engineLabel} model="${payload?.model || 'default'}"`);

        if (routing.targetBackend === 'strata') {
          const ready = await strataAdapter.ensureServerRunning({
            modelPath: payload?.modelPath || payload?.path,
            autoStart: Boolean(payload?.modelPath || payload?.path)
          });
          if (!ready.ok) {
            throw new Error(ready.error);
          }
          const result = await strataAdapter.chat({
            model: payload?.model,
            messages: payload?.messages || [],
            temperature: payload?.temperature ?? payload?.options?.temperature,
            maxTokens: payload?.maxTokens ?? payload?.max_tokens,
            tools: payload?.tools
          });
          return { ...result, targetBackend: 'strata', isMoe: true, engineLabel: routing.engineLabel };
        }

        const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (!res.ok) {
          throw new Error(`Ollama HTTP ${res.status}`);
        }
        const data = await res.json();
        return { ...data, targetBackend: 'llama', isMoe: false, engineLabel: routing.engineLabel };
      },

      async stream(payload, signal) {
        const routing = detectIfMoe(payload);
        console.log(`${routing.engineLabel} stream model="${payload?.model || 'default'}"`);

        if (routing.targetBackend === 'strata') {
          const endpoint = strataAdapter.defaultBaseUrl;
          return fetch(`${endpoint}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: payload?.model,
              messages: strataAdapter.normalizeMessages(payload?.messages || []),
              temperature: payload?.temperature ?? 0.7,
              max_tokens: payload?.maxTokens ?? payload?.max_tokens ?? 2048,
              ...(Array.isArray(payload?.tools) && payload.tools.length > 0 ? { tools: payload.tools } : {}),
              stream: true
            }),
            signal
          });
        }

        return fetch(`${OLLAMA_BASE}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal
        });
      }
    };

    SEAMS.MODEL.validateProvider(modelService);
    ctx.provide('model', modelService);
  }
};

module.exports = ModelPlugin;
