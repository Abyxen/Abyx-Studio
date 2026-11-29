'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

/**
 * ContextManager - Dynamic Context & Conversation Engine
 * 
 * References: Pi + OpenCode
 * 
 * Invariants:
 * - Dynamic context construction: selectively injects relevant instructions, skills, memories, and tools.
 * - Compaction NEVER silently erases the persistent transcript stored in SessionManager.
 * - Strict context token budgeting with validation before model inference.
 * - Automatic compaction with recent-message retention.
 * - Tool-output filtering: truncates excessive tool observations into compact summaries.
 */
class ContextManager {
  constructor(options = {}) {
    this.workspaceRoot = options.workspaceRoot || process.cwd();
    this.sharedMemory = options.sharedMemory || null;
    this.memoryManager = options.memoryManager || null;
    this.skillsService = options.skillsService || null;
    this.skillEngine = options.skillEngine || null;
    this.defaultContextLimit = options.defaultContextLimit || 8192;
    this.compactionThreshold = options.compactionThreshold || 0.75; // 75%
    this.recentMessagesCount = options.recentMessagesCount || 6;
    this.maxToolOutputChars = options.maxToolOutputChars || 6000;
    this.spillToDisk = options.spillToDisk !== false;
    this.spillDir = options.spillDir || path.join(this.workspaceRoot, '.abyx_scratch', 'tool_outputs');

    this.projectInstructionsCache = new Map();
  }

  /**
   * Fast character-based token estimator (~4 chars per token)
   */
  estimateTokens(textOrMessages) {
    if (!textOrMessages) return 0;
    if (typeof textOrMessages === 'string') {
      return Math.ceil(textOrMessages.length / 4);
    }
    if (Array.isArray(textOrMessages)) {
      const totalChars = textOrMessages.reduce((sum, msg) => {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
        const toolCalls = msg.tool_calls ? JSON.stringify(msg.tool_calls) : '';
        return sum + content.length + toolCalls.length;
      }, 0);
      return Math.ceil(totalChars / 4);
    }
    if (typeof textOrMessages === 'object') {
      return Math.ceil(JSON.stringify(textOrMessages).length / 4);
    }
    return 0;
  }

  /**
   * Queries llama-server's /tokenize endpoint for exact token counts when available,
   * falling back cleanly to estimateTokens().
   */
  async countTokensExact(textOrMessages, localBaseUrl = 'http://127.0.0.1:10086') {
    const content = typeof textOrMessages === 'string'
      ? textOrMessages
      : JSON.stringify(textOrMessages || '');
    if (!content) return 0;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`${localBaseUrl}/tokenize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.tokens)) return data.tokens.length;
      }
    } catch (_) {}
    return this.estimateTokens(textOrMessages);
  }

  /**
   * Calculates context token budget allocation
   */
  calculateBudget({
    modelContextLimit = this.defaultContextLimit,
    responseReserve = 2048,
    systemReserve = 1500,
    toolsReserve = 800
  } = {}) {
    const limit = Math.max(1024, modelContextLimit);
    const usableContext = Math.floor(limit * this.compactionThreshold);
    const historyBudget = Math.max(512, usableContext - systemReserve - toolsReserve);

    return {
      modelContextLimit: limit,
      usableContext,
      responseReserve,
      systemReserve,
      toolsReserve,
      historyBudget
    };
  }

  /**
   * Loads project-specific instructions from workspace files in priority order
   */
  loadProjectInstructions(customRoot = null) {
    const root = customRoot || this.workspaceRoot;
    if (this.projectInstructionsCache.has(root)) {
      return this.projectInstructionsCache.get(root);
    }

    const candidateFiles = [
      path.join(root, '.abyx', 'instructions.md'),
      path.join(root, 'AGENTS.md'),
      path.join(root, 'PROJECT_INSTRUCTIONS.md'),
      path.join(root, 'README.md')
    ];

    let instructions = '';
    for (const file of candidateFiles) {
      if (fs.existsSync(file)) {
        try {
          const content = fs.readFileSync(file, 'utf8').trim();
          if (content) {
            const fileName = path.basename(file);
            // Limit README to first 50 lines / 2000 chars to avoid prompt flooding
            const truncated = fileName === 'README.md'
              ? content.split('\n').slice(0, 50).join('\n').slice(0, 2000)
              : content.slice(0, 4000);
            instructions = `\n[Project Instructions from ${fileName}]:\n${truncated}\n`;
            break;
          }
        } catch (_) {}
      }
    }

    this.projectInstructionsCache.set(root, instructions);
    return instructions;
  }

  /**
   * Retrieves relevant skills matching user query/task keywords instead of dumping all skills
   */
  retrieveRelevantSkills(query, allSkills = [], maxSkills = 2, agentId = null) {
    if (this.skillEngine && typeof this.skillEngine.matchSkills === 'function') {
      const matched = this.skillEngine.matchSkills(query, { agentId, limit: maxSkills });
      if (matched.length > 0) return matched;
    }

    if (!query || !Array.isArray(allSkills) || allSkills.length === 0) return [];
    const queryLower = query.toLowerCase();
    const queryWords = queryLower.split(/\W+/).filter(w => w.length > 3);

    const scored = allSkills.map(skill => {
      let score = 0;
      const name = (skill.name || skill.id || '').toLowerCase();
      const desc = (skill.description || '').toLowerCase();

      if (queryLower.includes(name)) score += 10;
      for (const word of queryWords) {
        if (name.includes(word)) score += 5;
        if (desc.includes(word)) score += 2;
      }
      return { skill, score };
    });

    return scored
      .filter(s => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxSkills)
      .map(s => s.skill);
  }

  /**
   * Retrieves relevant memory facts & findings from MemoryManager or SharedMemory
   */
  retrieveRelevantMemories(query, maxMemories = 4, projectId = null, agentId = null) {
    if (this.memoryManager && typeof this.memoryManager.searchMemory === 'function') {
      try {
        const searched = this.memoryManager.searchMemory({
          query,
          projectId,
          agentId,
          limit: maxMemories
        });
        if (searched.length > 0) {
          return searched.map(s => ({
            agentId: s.agentId || 'memory',
            text: `[${s.level.toUpperCase()} / ${s.category}] ${s.title}: ${s.content}`
          }));
        }
      } catch (_) {}
    }

    if (!this.sharedMemory || !query) return [];
    try {
      const searchRes = this.sharedMemory.search(query);
      const findings = searchRes.findings || [];
      return findings.slice(0, maxMemories);
    } catch (_) {
      return [];
    }
  }

  /**
   * Spill oversized tool output to a scratch file so the agent can page through it via read_file
   */
  _spillOutputToDisk(toolName, rawText) {
    if (!this.spillToDisk || !rawText) return null;
    const safeName = String(toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${safeName}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.log`;
    const candidates = [this.spillDir, path.join(os.tmpdir(), 'abyx_tool_outputs')];

    for (const dir of candidates) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const fullPath = path.join(dir, fileName);
        fs.writeFileSync(fullPath, rawText, 'utf8');
        return fullPath;
      } catch (_) {}
    }
    return null;
  }

  _headTailPreview(text, maxChars) {
    const budget = Math.max(300, maxChars - 120);
    const headLen = Math.floor(budget * 0.45);
    const tailLen = Math.floor(budget * 0.45);
    const omitted = Math.max(0, text.length - headLen - tailLen);
    if (omitted <= 0) return text;
    return `${text.slice(0, headLen)}\n... [${omitted} chars omitted] ...\n${text.slice(-tailLen)}`;
  }

  /**
   * Filters and truncates excessive tool outputs to prevent context pollution,
   * spilling full output to disk for on-demand line-range inspection.
   */
  filterToolOutput(output, toolName = 'tool', maxChars = this.maxToolOutputChars) {
    if (!output) return output;

    const outputStr = typeof output === 'string' ? output : JSON.stringify(output);
    if (outputStr.length <= maxChars) {
      return output;
    }

    const rawText = typeof output === 'string'
      ? output
      : (typeof output.content === 'string'
          ? output.content
          : (typeof output.stdout === 'string' || typeof output.stderr === 'string')
            ? `STDOUT:\n${output.stdout || ''}\nSTDERR:\n${output.stderr || ''}`
            : JSON.stringify(output, null, 2));

    const totalLines = rawText.split('\n').length;
    const fullOutputPath = this._spillOutputToDisk(toolName, rawText);
    const inlineBudget = Math.min(maxChars, 3000);

    // Preserve structural fields if JSON object
    if (typeof output === 'object' && output !== null) {
      const filtered = {
        ok: output.ok,
        _filtered: true,
        _originalBytes: outputStr.length,
        _totalLines: totalLines
      };

      if (fullOutputPath) {
        filtered.fullOutputPath = fullOutputPath;
        filtered._pagingHint = 'Output truncated. Use read_file with startLine/endLine on fullOutputPath to inspect omitted sections.';
      }
      if (output.path) filtered.path = output.path;
      if (output.error) filtered.error = output.error;
      if (output.count !== undefined) filtered.count = output.count;
      if (output.exitCode !== undefined) filtered.exitCode = output.exitCode;

      if (typeof output.content === 'string') {
        filtered.preview = this._headTailPreview(output.content, inlineBudget);
      } else if (typeof output.stdout === 'string' || typeof output.stderr === 'string') {
        if (output.stdout) filtered.stdoutPreview = this._headTailPreview(output.stdout, Math.floor(inlineBudget * 0.6));
        if (output.stderr) filtered.stderrPreview = this._headTailPreview(output.stderr, Math.floor(inlineBudget * 0.4));
      } else if (Array.isArray(output.entries)) {
        filtered.entriesPreview = output.entries.slice(0, 30);
        filtered.totalEntries = output.entries.length;
      } else {
        filtered.preview = this._headTailPreview(outputStr, inlineBudget);
      }

      return filtered;
    }

    const preview = this._headTailPreview(outputStr, inlineBudget);
    const pathNote = fullOutputPath ? ` Full output (${totalLines} lines) saved to: ${fullOutputPath}` : '';
    return `[Filtered Observation from ${toolName} (${outputStr.length} chars).${pathNote}\n${preview}]`;
  }

  /**
   * Compacts ephemeral message window while preserving recent messages
   */
  compactMessageWindow(messages, historyBudget) {
    if (!Array.isArray(messages) || messages.length <= 4) {
      return messages;
    }

    const systemMessages = messages.filter(m => m.role === 'system');
    const conversationMessages = messages.filter(m => m.role !== 'system');

    if (conversationMessages.length <= this.recentMessagesCount) {
      return messages;
    }

    // Split conversation into older turns and recent turns
    const olderTurns = conversationMessages.slice(0, -this.recentMessagesCount);
    const recentTurns = conversationMessages.slice(-this.recentMessagesCount);

    // Summarize older turns with touched files, errors, and key actions
    let userGoal = '';
    const actionsTaken = [];
    const touchedFiles = new Set();
    const errorsSeen = [];

    for (const msg of olderTurns) {
      if (msg.role === 'user' && !userGoal) {
        userGoal = msg.content;
      } else if (msg.role === 'assistant' && msg.tool_calls) {
        msg.tool_calls.forEach(tc => {
          const fnName = tc.function?.name || tc.name;
          let argsPreview = '';
          try {
            const parsedArgs = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.args || {});
            const target = parsedArgs.path || parsedArgs.filePath || parsedArgs.command;
            if (target) {
              if (parsedArgs.path || parsedArgs.filePath) touchedFiles.add(String(target));
              argsPreview = ` (${String(target).slice(0, 60)})`;
            }
          } catch (_) {}
          actionsTaken.push(`Called ${fnName}${argsPreview}`);
        });
      } else if (msg.role === 'assistant' && msg.content) {
        actionsTaken.push(`Assistant: ${msg.content.slice(0, 140).replace(/\n+/g, ' ')}`);
      } else if (msg.role === 'tool') {
        const raw = typeof msg.content === 'string' ? msg.content : '';
        if (raw.includes('"ok":false') || raw.includes('"error"')) {
          errorsSeen.push(`${msg.name || 'tool'}: ${raw.slice(0, 120)}`);
        }
      }
    }

    const filesLine = touchedFiles.size > 0 ? `\n- Files Referenced/Modified: ${Array.from(touchedFiles).slice(-12).join(', ')}` : '';
    const errorsLine = errorsSeen.length > 0 ? `\n- Recent Errors Observed:\n${errorsSeen.slice(-4).map(e => `  ! ${e}`).join('\n')}` : '';
    const summaryContent = `[CONVERSATION CHECKPOINT SUMMARY]:
- Original User Goal: ${userGoal || 'User Task'}${filesLine}${errorsLine}
- Historical Progress (${olderTurns.length} turns compacted):
${actionsTaken.slice(-8).map(a => `  * ${a}`).join('\n')}
(End of summary. Recent messages follow verbatim)`;

    const compacted = [
      ...systemMessages,
      { role: 'system', content: summaryContent },
      ...recentTurns
    ];

    return compacted;
  }

  /**
   * Constructs dynamic context window for model inference
   */
  constructDynamicContext({
    session,
    taskQuery = '',
    systemPrompt = 'You are an autonomous AI engineering agent.',
    mode = 'build',
    availableTools = [],
    availableSkills = [],
    maxContextTokens = this.defaultContextLimit
  }) {
    const budget = this.calculateBudget({ modelContextLimit: maxContextTokens });

    // 1. Dynamic System Instructions
    const projectInstructions = this.loadProjectInstructions();
    const relevantSkills = this.retrieveRelevantSkills(taskQuery || session?.goal, availableSkills);
    const relevantMemories = this.retrieveRelevantMemories(taskQuery || session?.goal);

    let compositeSystem = systemPrompt;
    if (projectInstructions) {
      compositeSystem += `\n${projectInstructions}`;
    }

    if (relevantSkills.length > 0) {
      compositeSystem += `\n\n[Active Relevant Skills]:\n${relevantSkills.map(s => `- ${s.name}: ${s.description}`).join('\n')}`;
    }

    if (relevantMemories.length > 0) {
      compositeSystem += `\n\n[Relevant Project Findings]:\n${relevantMemories.map(m => `- [${m.agentId || 'memory'}] ${m.text}`).join('\n')}`;
    }

    if (mode === 'plan') {
      compositeSystem += `\n\n[MODE: PLAN ONLY] You are in exploratory planning mode. Do not modify files or run destructive commands.`;
    }

    // 2. Filter Active Tools by Mode
    const activeTools = availableTools.filter(t => {
      if (mode === 'plan') {
        const allowedInPlan = ['read_file', 'list_directory', 'search_files', 'diagnostics', 'symbols', 'navigate_browser'];
        return allowedInPlan.includes(t.name || t.function?.name);
      }
      return true;
    });

    // 3. Assemble Ephemeral Working Messages (Immutable session transcript preserved!)
    const rawMessages = session ? [...session.messages] : [{ role: 'user', content: taskQuery }];
    
    // Replace system prompt with dynamic composite system
    const workingMessages = [
      { role: 'system', content: compositeSystem },
      ...rawMessages.filter(m => m.role !== 'system')
    ];

    // 4. Compact Working Window if exceeding budget
    let currentTokens = this.estimateTokens(workingMessages);
    let finalMessages = workingMessages;

    if (currentTokens > budget.historyBudget) {
      finalMessages = this.compactMessageWindow(workingMessages, budget.historyBudget);
      currentTokens = this.estimateTokens(finalMessages);
    }

    // 5. Context Window Validation
    const validation = this.validateContextWindow(finalMessages, maxContextTokens);

    return {
      messages: finalMessages,
      tools: activeTools,
      budget,
      estimatedTokens: currentTokens,
      validation,
      metadata: {
        skillsInjected: relevantSkills.map(s => s.name),
        memoriesInjectedCount: relevantMemories.length,
        hasProjectInstructions: Boolean(projectInstructions),
        mode
      }
    };
  }

  /**
   * Validates that constructed context fits within the model's physical window
   */
  validateContextWindow(messages, maxContextLimit = this.defaultContextLimit) {
    const tokens = this.estimateTokens(messages);
    const valid = tokens <= maxContextLimit;
    return {
      valid,
      tokens,
      limit: maxContextLimit,
      usageRatio: Number((tokens / maxContextLimit).toFixed(3)),
      overBudget: !valid ? tokens - maxContextLimit : 0
    };
  }
}

module.exports = ContextManager;
