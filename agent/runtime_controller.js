'use strict';

const { EventEmitter } = require('node:events');
const SessionManager = require('./session_manager');
const ModelAdapter = require('./model_adapter');
const CancellationManager = require('./cancellation_manager');
const EventNormalizer = require('./event_normalizer');
const ContextManager = require('./context_manager');
const { DoomLoopDetector } = require('../harness/control_flow');

const READ_ONLY_TOOLS = new Set([
  'read_file', 'list_directory', 'list_dir', 'search_files', 'grep_search',
  'find_by_name', 'diagnostics', 'symbols', 'find_definition', 'find_references',
  'search_living_memory', 'system_info', 'git_status', 'git_diff', 'git_log'
]);

const MUTATING_FILE_TOOLS = new Set([
  'write_file', 'edit_file', 'create_file', 'replace_in_file', 'patch_file', 'append_file'
]);

/**
 * RuntimeController - Master Execution Controller for Unified Agent Sessions
 * 
 * Primary reference: Pi + OpenCode
 * Responsibilities:
 * - Bounded autonomous turn loop (step ceiling, turn timeouts)
 * - Provider capability aware inference via ModelAdapter
 * - Dynamic context construction via ContextManager (instructions, skills, memories, tools)
 * - Tool-output filtering: truncates excessive tool observations to prevent context pollution
 * - Robust tool-call handling (JSON repair, multi-tool execution)
 * - Error recovery: captures error observations so model can adapt
 * - Automatic compaction with recent-message retention
 * - Immutable persistent transcript preservation
 */
class RuntimeController extends EventEmitter {
  constructor({
    modelRouter,
    toolGateway,
    policyEngine = null,
    logger = null,
    lspTool = null,
    verificationEngine = null,
    options = {}
  }) {
    super();
    this.modelAdapter = new ModelAdapter({ modelRouter });
    this.toolGateway = toolGateway;
    this.policyEngine = policyEngine;
    this.logger = logger;
    this.lspTool = lspTool || toolGateway?.lspTool || null;
    this.verificationEngine = verificationEngine || null;
    this.options = options;

    this.sessionManager = new SessionManager(options);
    this.cancellationManager = new CancellationManager();

    this.maxSteps = options.maxSteps || 15;
    this.contextWindowLimit = options.contextWindowLimit || 8192;
    this.verifyOnComplete = options.verifyOnComplete !== false;

    this.contextManager = new ContextManager({
      workspaceRoot: options.workspaceRoot || process.cwd(),
      sharedMemory: options.sharedMemory || null,
      memoryManager: options.memoryManager || null,
      skillEngine: options.skillEngine || null,
      defaultContextLimit: this.contextWindowLimit,
      compactionThreshold: options.compactionThreshold || 0.75
    });
  }

  /**
   * Safe JSON argument parser with repair capabilities
   */
  parseToolArguments(rawArgs) {
    if (typeof rawArgs === 'object' && rawArgs !== null) return rawArgs;
    if (!rawArgs || typeof rawArgs !== 'string') return {};

    try {
      return JSON.parse(rawArgs);
    } catch (_) {
      // Attempt repair: strip markdown code blocks
      const clean = rawArgs.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      try {
        return JSON.parse(clean);
      } catch (err) {
        return { _raw: rawArgs, _parseError: err.message };
      }
    }
  }

  /**
   * Execute an autonomous session run
   */
  async runSession({
    sessionId = null,
    goal = null,
    model = 'auto',
    provider = 'local_llama_server',
    mode = 'build',
    systemPrompt = null,
    maxTokens = null,
    signal = null,
    onEvent = null
  }) {
    // 1. Resolve or create genuine session
    let session = sessionId ? this.sessionManager.getSession(sessionId) : null;
    if (!session) {
      session = this.sessionManager.createSession({
        id: sessionId,
        goal: goal || 'Untitled Task',
        model,
        provider,
        mode,
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(maxTokens ? { maxTokens } : {})
      });
    } else if (goal) {
      session.messages.push({ role: 'user', content: goal });
      session.transcript.push({
        type: 'user_prompt',
        content: goal,
        timestamp: new Date().toISOString()
      });
    }

    session.status = 'running';
    if (this.policyEngine) {
      this.policyEngine.setMode(mode || session.mode || 'build');
    }

    const normalizer = new EventNormalizer(session.id);
    const cancelToken = this.cancellationManager.createToken(session.id);

    const emitEvent = (type, data) => {
      const normalized = normalizer.normalize(type, data);
      this.emit(type, normalized);
      if (typeof onEvent === 'function') {
        try { onEvent(type, normalized); } catch (_) {}
      }
      if (this.logger) {
        this.logger.recordEvent({ ...normalized, timestamp: new Date().toISOString() });
      }
    };

    emitEvent('session:start', { sessionId: session.id, goal: session.goal, model: session.model });

    let stepCount = 0;
    let completed = false;
    let finalAnswer = null;
    const doomDetector = new DoomLoopDetector(10, 3);
    const mutatedFiles = new Set();
    let verificationRetries = 0;

    try {
      while (stepCount < this.maxSteps && !completed) {
        // Check cancellation
        if ((signal && signal.aborted) || cancelToken.signal.aborted) {
          session.status = 'cancelled';
          this.sessionManager.saveSession(session);
          emitEvent('session:cancelled', { reason: 'Execution cancelled by user' });
          return { ok: false, cancelled: true, sessionId: session.id, turnsCount: session.turnsCount };
        }

        stepCount++;
        session.turnsCount = stepCount;
        emitEvent('turn:start', { step: stepCount, maxSteps: this.maxSteps });

        // Dynamic Context Construction & Token Budgeting (Pi + OpenCode)
        const allToolSchemas = this.toolGateway ? this.toolGateway.registry.getFunctionSchemas() : [];
        const dynamicCtx = this.contextManager.constructDynamicContext({
          session,
          taskQuery: session.goal,
          systemPrompt: session.systemPrompt,
          mode: session.mode,
          availableTools: allToolSchemas,
          maxContextTokens: this.contextWindowLimit
        });

        if (dynamicCtx.metadata.skillsInjected.length > 0) {
          emitEvent('context:skills_injected', { skills: dynamicCtx.metadata.skillsInjected });
        }

        // Model Inference Call
        emitEvent('reasoning:start', { step: stepCount });
        const response = await this.modelAdapter.chat({
          messages: dynamicCtx.messages,
          tools: dynamicCtx.tools.length > 0 ? dynamicCtx.tools : undefined,
          model: session.model,
          provider: session.provider,
          maxTokens: maxTokens || session.maxTokens || undefined,
          signal: cancelToken.signal,
          onChunk: (token, meta) => {
            if (token) emitEvent('token:delta', { step: stepCount, token });
            if (meta?.reasoning) emitEvent('reasoning:delta', { step: stepCount, reasoning: meta.reasoning });
          }
        });

        const choice = response.choices && response.choices[0];
        const message = choice ? choice.message : { content: '' };

        if (response.engineLabel) {
          emitEvent('model:routed', {
            step: stepCount,
            model: response.model,
            targetBackend: response.targetBackend || 'llama',
            isMoe: Boolean(response.isMoe),
            engineLabel: response.engineLabel
          });
        }

        if (message.reasoning_content) {
          emitEvent('reasoning:delta', { step: stepCount, reasoning: message.reasoning_content });
        }

        const toolCalls = message.tool_calls || [];

        if (toolCalls.length > 0) {
          session.messages.push({
            role: 'assistant',
            content: message.content || '',
            reasoning_content: message.reasoning_content,
            tool_calls: toolCalls
          });

          const parsedCalls = toolCalls.map((call) => ({
            call,
            toolName: call.function ? call.function.name : call.name,
            toolArgs: this.parseToolArguments(call.function?.arguments || call.args)
          }));

          const runSingleCall = async ({ call, toolName, toolArgs }) => {
            emitEvent('tool:call:requested', { step: stepCount, callId: call.id, tool: toolName, args: toolArgs });

            let rawToolResult;
            let exitCode = 0;
            try {
              rawToolResult = await this.toolGateway.execute(toolName, toolArgs, {
                sessionId: session.id,
                step: stepCount,
                callId: call.id
              });
              if (rawToolResult && rawToolResult.ok === false) exitCode = 1;
            } catch (toolErr) {
              // Error Recovery: Record error as observation so model can adapt
              rawToolResult = { ok: false, error: toolErr.message };
              exitCode = 1;
            }

            if (exitCode === 0 && MUTATING_FILE_TOOLS.has(toolName) && (toolArgs.path || toolArgs.filePath)) {
              mutatedFiles.add(toolArgs.path || toolArgs.filePath);
            }

            const loopCheck = doomDetector.recordAndCheck(toolName, toolArgs, exitCode);
            if (loopCheck.isLoop) {
              emitEvent('doom_loop:detected', { step: stepCount, tool: toolName, reason: loopCheck.reason });
              rawToolResult = {
                ...(typeof rawToolResult === 'object' && rawToolResult !== null ? rawToolResult : { result: rawToolResult }),
                _doomLoopWarning: `${loopCheck.reason} Change your approach or report the blocker instead of repeating the same call.`
              };
            }

            // Filter tool output to protect context budget (with spill-to-disk paging)
            const filteredResult = this.contextManager.filterToolOutput(rawToolResult, toolName);

            emitEvent('tool:call:result', {
              step: stepCount,
              callId: call.id,
              tool: toolName,
              result: filteredResult
            });

            return { call, toolName, toolArgs, rawToolResult, filteredResult };
          };

          // Execute independent read-only tool calls in parallel; serialize mutating calls
          const allReadOnly = parsedCalls.length > 1 && parsedCalls.every((c) => READ_ONLY_TOOLS.has(c.toolName));
          const executed = allReadOnly
            ? await Promise.all(parsedCalls.map(runSingleCall))
            : await (async () => {
                const results = [];
                for (const item of parsedCalls) {
                  results.push(await runSingleCall(item));
                }
                return results;
              })();

          for (const { call, toolName, toolArgs, rawToolResult, filteredResult } of executed) {
            // Ephemeral message array receives filtered observation
            session.messages.push({
              role: 'tool',
              tool_call_id: call.id,
              name: toolName,
              content: JSON.stringify(filteredResult)
            });

            // Immutable persistent transcript receives complete turn record
            this.sessionManager.recordTurn(session.id, {
              step: stepCount,
              type: 'tool_execution',
              tool: toolName,
              args: toolArgs,
              result: rawToolResult,
              filtered: filteredResult !== rawToolResult
            });
          }

          this.sessionManager.saveSession(session);
        } else {
          // Post-edit verification gate before accepting completion
          if (this.verifyOnComplete && mutatedFiles.size > 0 && this.lspTool && verificationRetries < 2 && stepCount < this.maxSteps) {
            const diagFailures = [];
            for (const filePath of mutatedFiles) {
              try {
                const diag = await this.lspTool.diagnostics({ path: filePath });
                if (diag && diag.valid === false && Array.isArray(diag.diagnostics) && diag.diagnostics.length > 0) {
                  diagFailures.push({ filePath, diagnostics: diag.diagnostics });
                }
              } catch (_) {}
            }

            if (diagFailures.length > 0) {
              verificationRetries++;
              emitEvent('verification:failed', { step: stepCount, failures: diagFailures });
              session.messages.push({
                role: 'assistant',
                content: message.content || ''
              });
              session.messages.push({
                role: 'user',
                content: `[HARNESS VERIFICATION GATE] Syntax/diagnostic errors were detected in modified files. Fix these errors before finishing:\n${JSON.stringify(diagFailures, null, 2)}`
              });
              this.sessionManager.saveSession(session);
              continue;
            }
            emitEvent('verification:passed', { step: stepCount, filesChecked: Array.from(mutatedFiles) });
          }

          // Model completed answer
          finalAnswer = (message.content && message.content.trim()) || (message.reasoning_content && message.reasoning_content.trim()) || 'Task completed';
          completed = true;

          session.messages.push({
            role: 'assistant',
            content: finalAnswer,
            reasoning_content: message.reasoning_content
          });

          // Record final answer in immutable transcript
          this.sessionManager.recordTurn(session.id, {
            step: stepCount,
            type: 'final_answer',
            content: finalAnswer
          });

          emitEvent('turn:end', { step: stepCount, answer: finalAnswer });
        }
      }

      session.status = completed ? 'completed' : 'failed';
      
      // Save context checkpoint
      this.sessionManager.addCheckpoint(session.id, {
        summary: `Session completed with ${session.turnsCount} turns`,
        finalAnswer: finalAnswer ? finalAnswer.slice(0, 200) : null
      });

      this.sessionManager.saveSession(session);
      this.cancellationManager.dispose(session.id);

      const summary = {
        ok: completed,
        sessionId: session.id,
        turnsCount: session.turnsCount,
        result: finalAnswer,
        session
      };

      emitEvent('session:completed', summary);
      return summary;
    } catch (err) {
      session.status = 'failed';
      session.lastError = err.message;
      this.sessionManager.saveSession(session);
      this.cancellationManager.dispose(session.id);

      emitEvent('session:error', { error: err.message, stepCount });
      return {
        ok: false,
        error: err.message,
        sessionId: session.id,
        turnsCount: session.turnsCount
      };
    }
  }

  cancelSession(sessionId, reason = 'Cancelled by user') {
    this.cancellationManager.cancel(sessionId, reason);
    return this.sessionManager.cancelSession(sessionId, reason);
  }

  branchSession(parentSessionId, options = {}) {
    return this.sessionManager.branchSession(parentSessionId, options);
  }

  resumeSession(sessionId, options = {}) {
    return this.runSession({ ...options, sessionId });
  }
}

module.exports = RuntimeController;
